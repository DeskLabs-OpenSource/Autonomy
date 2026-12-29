// O processo do estúdio: recebe eventos e trabalha a fila. Pode morrer a qualquer momento.
import { setTimeout as sleep } from "node:timers/promises";
import pg from "pg";
import { workOnce } from "../../../src/index.ts";
import { transact } from "../common/db.ts";
import { serve } from "../common/protocol.ts";
import { httpProvider } from "../provider.ts";
import { agentsOf } from "./agents.ts";
import { estudioRoutes, type EstudioDeps } from "./estudio.ts";

const { APP_URL, SYSTEM_URL, INSTALLATION_ID, SECRET_KEY, PROVIDER_URL, PORT, LEASE_SECONDS } = process.env as Record<string, string>;
const app = new pg.Pool({ connectionString: APP_URL });
const deps: EstudioDeps = {
  system: transact(new pg.Pool({ connectionString: SYSTEM_URL })), forOrganization: (id) => transact(app, id),
  provider: httpProvider(PROVIDER_URL!), installation_id: INSTALLATION_ID!, key: SECRET_KEY!,
};
const { url } = await serve(estudioRoutes(deps), Number(PORT ?? 0));
console.log(url);
// Quem subiu o processo morreu: não fica um órfão rodando.
process.stdin.resume().once("end", () => process.exit());
const options = { system: deps.system, forOrganization: deps.forOrganization, handlers: agentsOf(deps), lease_seconds: Number(LEASE_SECONDS ?? 60) };
// Dois trabalhadores: a narrativa e os recursos visuais andam ao mesmo tempo.
const loop = async (): Promise<never> => {
  for (;;) if ((await workOnce(options).catch((error) => (console.error(error), null))) === null) await sleep(100);
};
await Promise.all([loop(), loop()]);
