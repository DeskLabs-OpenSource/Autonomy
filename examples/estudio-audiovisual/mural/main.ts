// O processo do Mural: servidor e entrega de eventos. Recebe tudo pelo ambiente e diz a URL na saída.
import { setTimeout as sleep } from "node:timers/promises";
import pg from "pg";
import { transact } from "../common/db.ts";
import { serve } from "../common/protocol.ts";
import { deliverOne, muralRoutes, type MuralDeps } from "./mural.ts";

const { APP_URL, SYSTEM_URL, INSTALLATION_ID, SECRET_KEY, PORT, RETRY_MS } = process.env as Record<string, string>;
const app = new pg.Pool({ connectionString: APP_URL });
const deps: MuralDeps = { system: transact(new pg.Pool({ connectionString: SYSTEM_URL })), forOrganization: (id) => transact(app, id), installation_id: INSTALLATION_ID!, key: SECRET_KEY! };
const { url } = await serve(muralRoutes(deps), Number(PORT ?? 0));
console.log(url);
// Quem subiu o processo morreu: não fica um órfão rodando.
process.stdin.resume().once("end", () => process.exit());
for (;;) if (!(await deliverOne(deps, Number(RETRY_MS ?? 1000)).catch((error) => (console.error(error), false)))) await sleep(50);
