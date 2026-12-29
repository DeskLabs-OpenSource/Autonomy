// Aplica a sabotagem de cada cenário numa cópia temporária e exige que ESSE cenário caia, por asserção.
// Uso: node evaluations/sabotage.ts [C07 C12 ...]
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

interface Scenario {
  id: string;
  nome: string;
  sabotagem: { arquivo: string; trecho: string; troca: string }[];
}
const root = fileURLToPath(new URL("..", import.meta.url));
const all: Scenario[] = JSON.parse(readFileSync(join(root, "evaluations/cenarios.json"), "utf8"));
const wanted = process.argv.slice(2);
const chosen = all.filter(({ id }) => wanted.length === 0 || wanted.includes(id));
const copy = mkdtempSync(join(tmpdir(), "autonomy-cenarios-"));
let survived = 0;

function run(ids: string[]): string {
  const { stdout, stderr } = spawnSync(process.execPath, ["--test", "--test-reporter=tap", `--test-name-pattern=^(${ids.join("|")}) `, "evaluations/cenarios.test.ts"], { cwd: copy, encoding: "utf8", timeout: 300_000 });
  return stdout + stderr;
}
/** Só vale cair pela conferência do cenário. Arquivo quebrado ou exceção solta não provam a regra. */
function fell(output: string, id: string): boolean {
  const report = output.match(new RegExp(`^not ok \\d+ - ${id} [^\\n]*\\n([\\s\\S]*?)^  \\.\\.\\.`, "m"))?.[1];
  return report !== undefined && report.includes("code: 'ERR_ASSERTION'");
}

try {
  for (const item of ["src", "sql", "test", "examples", "evaluations", "package.json"]) cpSync(join(root, item), join(copy, item), { recursive: true });
  symlinkSync(join(root, "node_modules"), join(copy, "node_modules"));
  const green = run(chosen.map(({ id }) => id));
  const notGreen = chosen.filter(({ id }) => !new RegExp(`^ok \\d+ - ${id} `, "m").test(green));
  if (notGreen.length > 0) throw new Error(`precisam estar verdes antes da sabotagem: ${notGreen.map(({ id }) => id).join(", ")}\n${green}`);
  for (const { id, nome, sabotagem } of chosen) {
    const originals = new Map<string, string>();
    for (const { arquivo, trecho, troca } of sabotagem) {
      const path = join(copy, arquivo);
      const text = readFileSync(path, "utf8");
      if (!originals.has(path)) originals.set(path, text);
      if (text.split(trecho).length !== 2) throw new Error(`${id}: o trecho precisa aparecer uma vez em ${arquivo}: ${trecho}`);
      writeFileSync(path, text.replace(trecho, () => troca));
    }
    const output = run([id]);
    for (const [path, text] of originals) writeFileSync(path, text);
    const caught = fell(output, id);
    if (!caught) survived += 1;
    console.log(`${caught ? "caiu" : "SOBREVIVEU"}  ${id} ${nome}  <-  ${sabotagem.map(({ arquivo }) => arquivo).join(", ")}`);
    if (!caught) console.log(output);
  }
} finally {
  rmSync(copy, { recursive: true, force: true });
}
console.log(`${chosen.length - survived} de ${chosen.length} sabotagens derrubaram o próprio cenário`);
process.exitCode = survived === 0 && chosen.length > 0 ? 0 : 1;
