// Quebra uma regra de cada vez, numa cópia temporária, e exige que o teste dela caia.
// Teste que continua verde com a regra quebrada não prova a regra.
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

interface Sabotage {
  file: string;
  find: string;
  replace: string;
  test: string;
  /** Começo do nome do teste que precisa cair. */
  falls: string;
}

const CASES: Sabotage[] = [
  // effects
  { file: "src/effects.ts", find: "if (!checked.absence_is_proof && !keyHonored) {", replace: "if (false) {", test: "effects", falls: "receptor que não declara respeitar a chave" },
  { file: "src/effects.ts", find: "keyAgeSeconds < request.key_ttl_seconds", replace: "true", test: "effects", falls: "passado o prazo em que o receptor guarda" },
  { file: "src/effects.ts", find: 'return settle({ outcome: "unknown", reason: effect.reason ?? "no answer from a previous attempt" }, "query");', replace: 'return settle({ outcome: "not_applied", reason: "não achei" }, "query");', test: "effects", falls: "a conferência que não achou" },
  { file: "src/effects.ts", find: 'if (inFlight) return { action: "in_progress", effect: current };', replace: "", test: "effects", falls: "duas conexões ao mesmo tempo" },
  { file: "src/effects.ts", find: "JSON.parse(effect.body!)", replace: "request.body", test: "effects", falls: "resposta perdida vira unknown" },
  { file: "src/effects.ts", find: "idempotency_key = case when $3 then gen_random_uuid() else idempotency_key end,", replace: "idempotency_key = gen_random_uuid(),", test: "effects", falls: "resposta perdida vira unknown" },
  { file: "src/effects.ts", find: '    result = { outcome: "unknown", reason: messageOf(error) };', replace: '    result = { outcome: "not_applied", reason: messageOf(error) };', test: "effects", falls: "resposta perdida vira unknown" },
  { file: "src/effects.ts", find: "($3 = 'applied' or e.flight_token = $2)", replace: "e.flight_token = $2", test: "effects", falls: "quem perdeu a vez" },
  { file: "src/effects.ts", find: "last.outcome === \"unknown\" && ", replace: "", test: "effects", falls: "sexta, segunda e sexta" },
  { file: "sql/effects.sql", find: "alter table autonomy.effects force row level security;\ncreate policy organization_isolation on autonomy.effects\n  using (organization_id = autonomy.current_organization())", replace: "create policy organization_isolation on autonomy.effects\n  using (true)", test: "effects", falls: "a mesma operação em duas organizações" },
  // executions
  { file: "src/executions.ts", find: "for update skip locked)", replace: ")", test: "executions", falls: "uma execução é de um trabalhador só" },
  { file: "src/executions.ts", find: "${set} where id = $1 and lease_token = $2 returning *", replace: "${set} where id = $1 and $2::uuid is not null returning *", test: "executions", falls: "reserva vencida volta para a fila" },
  { file: "src/executions.ts", find: "or attempts >= max_attempts then 'failed'\n", replace: "then 'failed'\n", test: "executions", falls: "quem derruba o processo toda vez" },
  { file: "src/executions.ts", find: "$3), run_limit_at), updated_at", replace: "$3), 'infinity'), updated_at", test: "executions", falls: "a batida segura a reserva" },
  { file: "src/executions.ts", find: "state = 'submitted', attempts = greatest(attempts - 1, 0), error", replace: "state = 'submitted', error", test: "executions", falls: "adiar não gasta tentativa" },
  { file: "src/executions.ts", find: "(waiting_for is distinct from $2 or (state = 'input_required' and run_at > ${NOW(4)}))", replace: "true", test: "executions", falls: "sem resposta até o prazo" },
  { file: "src/executions.ts", find: "input.agent === parent.agent || parent.lineage.includes(input.agent)", replace: "false", test: "executions", falls: "EXPERIMENTAL: ciclo, profundidade e orçamento" },
  { file: "src/executions.ts", find: "if (input.budget.limit > left)", replace: "if (false)", test: "executions", falls: "EXPERIMENTAL: ciclo, profundidade e orçamento" },
  { file: "src/executions.ts", find: 'if (rows[0]) await q("select pg_advisory_xact_lock(hashtextextended($1::text, 0))", [rows[0].root_id]);', replace: "", test: "executions", falls: "EXPERIMENTAL: o pai dorme e acorda" },
  { file: "sql/executions.sql", find: "    insert into autonomy.pending_items (organization_id, execution_id, reason, created_at)\n    values (new.organization_id, new.id, coalesce(new.error, 'failed'), new.updated_at);", replace: "    null;", test: "executions", falls: "falha com saldo espera" },
  { file: "sql/executions.sql", find: "    new.state := 'canceled';", replace: "    null;", test: "executions", falls: "cancelado não volta para a fila" },
  { file: "sql/executions.sql", find: "if old.state in ('completed', 'failed', 'canceled', 'rejected') then\n    raise", replace: "if false then\n    raise", test: "executions", falls: "estado final não muda" },
  { file: "src/worker.ts", find: "    if (done) return done;\n    const { rows }", replace: "    const { rows }", test: "executions", falls: "a retomada continua do passo" },
  { file: "src/worker.ts", find: "if (!held.rows[0]) throw loseLease();", replace: "", test: "executions", falls: "quem perdeu a posse não grava" },
  { file: "src/worker.ts", find: "Promise.race([running, leaseGone])", replace: "running", test: "executions", falls: "handler travado que ignora" },
  { file: "src/worker.ts", find: ', outcome: "not_applied", ...at()', replace: ", ...at()", test: "executions", falls: "quem trabalha diz quando nada foi feito" },
  { file: "src/worker.ts", find: ", outcome: error.outcome }", replace: " }", test: "executions", falls: "quem trabalha diz quando nada foi feito" },
  // approvals
  { file: "src/approvals.ts", find: "and state = 'approved' and consumed_at is null and expires_at", replace: "and state = 'approved' and expires_at", test: "approvals", falls: "aprovado, o conteúdo exato" },
  { file: "src/approvals.ts", find: "and consumed_at is null and expires_at > ${NOW(4)}", replace: "and consumed_at is null and ${NOW(4)} is not null", test: "approvals", falls: "o prazo é conferido no ato do consumo" },
  { file: "src/approvals.ts", find: "state = 'pending' and expires_at > ${NOW(6)}", replace: "state = 'pending' and ${NOW(6)} is not null", test: "approvals", falls: "o prazo é conferido no ato da decisão" },
  { file: "src/approvals.ts", find: "and content_hash = $2 and state = 'approved'", replace: "and $2::text is not null and state = 'approved'", test: "approvals", falls: "um caractere diferente" },
  { file: "sql/approvals.sql", find: "grant update (state, decided_at, decided_by, reason, consumed_at, consumed_by)", replace: "grant update", test: "approvals", falls: "o banco não deixa trocar o conteúdo" },
  // budget
  { file: "src/budget.ts", find: "scope = $1 and unit = $2 for update`", replace: "scope = $1 and unit = $2`", test: "budget", falls: "vinte reservas simultâneas" },
  { file: "src/budget.ts", find: "(spent ?? reservation.amount)", replace: "(spent ?? 0)", test: "budget", falls: "o acerto usa o gasto real" },
  { file: "src/budget.ts", find: "if (reservation.state === state) return budget;", replace: "", test: "budget", falls: "o acerto usa o gasto real" },
  { file: "src/budget.ts", find: "const used = slice.spent + slice.reserved;", replace: "const used = slice.spent;", test: "budget", falls: "a parte do filho sai" },
  // events
  { file: "sql/events.sql", find: "grant select, insert on autonomy.events to autonomy_app;", replace: "grant all on autonomy.events to autonomy_app;", test: "events", falls: "a aplicação não altera nem apaga" },
  { file: "src/shared.ts", find: "if (hop > max)", replace: "if (false)", test: "events", falls: "acima do teto de saltos" },
];

const root = fileURLToPath(new URL("..", import.meta.url));
const copy = mkdtempSync(join(tmpdir(), "autonomy-sabotage-"));
let survived = 0;

/** Os nomes dos testes que passaram e caíram num arquivo de teste. */
function run(test: string): { passed: string[]; failed: string[]; output: string } {
  const { stdout, stderr } = spawnSync(process.execPath, ["--test", "--test-reporter=tap", "--test-timeout=20000", `test/${test}.test.ts`], { cwd: copy, encoding: "utf8" });
  const names = (pattern: RegExp): string[] => [...stdout.matchAll(pattern)].map((match) => match[1]!);
  return { passed: names(/^ok \d+ - (.*)$/gm), failed: names(/^not ok \d+ - (.*)$/gm), output: stdout + stderr };
}

try {
  for (const folder of ["src", "sql", "test", "package.json"]) cpSync(join(root, folder), join(copy, folder), { recursive: true });
  symlinkSync(join(root, "node_modules"), join(copy, "node_modules"));

  for (const test of new Set(CASES.map((one) => one.test))) {
    const { failed, passed, output } = run(test);
    if (failed.length > 0 || passed.length === 0) throw new Error(`${test} precisa estar verde antes da sabotagem:\n${output}`);
  }
  for (const { file, find, replace, test, falls } of CASES) {
    const path = join(copy, file);
    const original = readFileSync(path, "utf8");
    if (original.split(find).length !== 2) throw new Error(`o trecho a sabotar precisa aparecer uma vez em ${file}: ${find}`);
    writeFileSync(path, original.replace(find, () => replace));
    const { passed, failed } = run(test);
    writeFileSync(path, original);
    // Sem nenhum teste verde, o arquivo só quebrou: isso não prova que o teste certo pegou o erro.
    const caught = passed.length > 0 && failed.some((name) => name.startsWith(falls));
    if (!caught) survived += 1;
    console.log(`${caught ? "caiu" : "SOBREVIVEU"}  ${file}: ${find.split("\n")[0]!.trim().slice(0, 70)}  ->  ${failed.join("; ").slice(0, 200) || "nenhum teste caiu"}`);
  }
} finally {
  rmSync(copy, { recursive: true, force: true });
}
console.log(`${CASES.length - survived} de ${CASES.length} sabotagens derrubaram o teste esperado`);
process.exitCode = survived === 0 ? 0 : 1;
