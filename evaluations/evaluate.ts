// `npm run evaluate`: roda os cenários e o verificador do Protocol, imprime as tabelas e grava resultado.json.
// Cenário sem teste, ou pulado, é "não medido", e nunca conta como aprovado.
import { readFileSync, writeFileSync } from "node:fs";
import { run } from "node:test";
import { fileURLToPath } from "node:url";
import { conformance } from "./conformidade.ts";
import { setup } from "./setup.ts";

type Status = "passou" | "falhou" | "não medido";
const here = (file: string): string => fileURLToPath(new URL(file, import.meta.url));
const scenarios: { id: string; nome: string; camada: string }[] = JSON.parse(readFileSync(here("cenarios.json"), "utf8"));

const seen = new Map<string, { status: Status; ms?: number; detail?: string }>();
const problems: string[] = [];
for await (const { type, data } of run({ files: [here("cenarios.test.ts"), here("vendor.test.ts")] }) as AsyncIterable<{ type: string; data: any }>) {
  if (type !== "test:pass" && type !== "test:fail") continue;
  const id = String(data.name).match(/^(C\d\d) /)?.[1];
  const error = data.details?.error?.cause?.message ?? data.details?.error?.message;
  if (id && seen.has(id)) problems.push(`${id} tem mais de um teste`);
  if (id) {
    const skipped = data.skip !== undefined || data.todo !== undefined;
    seen.set(id, { status: skipped ? "não medido" : type === "test:pass" ? "passou" : "falhou", ms: Math.round(data.details.duration_ms), ...(skipped ? { detail: String(data.skip ?? data.todo) } : error && { detail: String(error) }) });
  } else if (type === "test:fail") problems.push(`${data.name}: ${error}`);
}
const results = scenarios.map(({ id, nome, camada }) => ({ id, nome, camada, ...(seen.get(id) ?? { status: "não medido" as Status, detail: "não há teste com este ID" }) }));
for (const id of seen.keys()) if (!scenarios.some((one) => one.id === id)) problems.push(`${id} não está em cenarios.json`);

console.log("Cenários de autonomia. Agentes fixos, sem modelo de linguagem: nada aqui mede qualidade de texto.\n");
for (const { id, nome, camada, status, ms, detail } of results) console.log(`${id}  ${nome.padEnd(34)}${camada.padEnd(10)}${status.padEnd(12)}${String(ms ?? "").padStart(6)} ms${status === "passou" ? "" : `  ${detail?.split("\n")[0]}`}`);
const count = (list: { status: string }[], status: string): number => list.filter((one) => one.status === status).length;
console.log(`\n${count(results, "passou")} passou, ${count(results, "falhou")} falhou, ${count(results, "não medido")} não medido`);

const world = await setup();
const reports = await conformance(world).finally(() => world.close());
console.log("\nVerificador do DeskLabs Protocol 0.1.0. Cada perfil inclui core.");
for (const { product, profile, verdict, report } of reports) {
  console.log(`\n${product}, ${profile}: ${count(report, "passou")} passou, ${count(report, "falhou")} falhou, ${count(report, "não se aplica")} não se aplica, ${count(report, "não medido")} não medido. Provas automáticas: ${verdict}`);
  for (const { id, status, detail } of report) if (status !== "passou") console.log(`  ${id.padEnd(22)}${status.padEnd(15)}${detail ?? ""}`);
}
for (const problem of problems) console.error(problem);

writeFileSync(here("resultado.json"), `${JSON.stringify({ quando: new Date().toISOString(), node: process.version, cenarios: results, conformidade: reports }, null, 2)}\n`);
console.log("\nGravado em evaluations/resultado.json");
// "não medido" num cenário não reprova, mas aparece. No verificador, só falta o que é prova do produto.
process.exitCode = problems.length === 0 && count(results, "falhou") === 0 && results.some((one) => one.status === "passou") && reports.every(({ verdict }) => verdict === "conforme") ? 0 : 1;
