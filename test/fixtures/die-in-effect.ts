// Processo que grava a chave, faz a chamada e morre antes de gravar o recibo.
import pg from "pg";
import { runEffect } from "../../src/effects.ts";
import { transact } from "../db.ts";

const [url, organization, operation] = process.argv.slice(2) as [string, string, string];
await runEffect(transact(new pg.Pool({ connectionString: url }), organization), {
  operation,
  body: { valor: 1 },
  flight_seconds: 1,
  send: async (attempt) => {
    process.stdout.write(`${attempt.idempotency_key}\n`, () => process.kill(process.pid, "SIGKILL"));
    return new Promise(() => undefined);
  },
});
