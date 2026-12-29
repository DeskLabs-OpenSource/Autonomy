// Trabalhador que termina o primeiro passo e morre no meio do segundo.
import pg from "pg";
import { workOnce } from "../../src/worker.ts";
import { transact } from "../db.ts";

const [systemUrl, appUrl] = process.argv.slice(2) as [string, string];
const app = new pg.Pool({ connectionString: appUrl });
await workOnce({
  system: transact(new pg.Pool({ connectionString: systemUrl })),
  forOrganization: (id) => transact(app, id),
  lease_seconds: 1,
  handlers: {
    video: async (ctx) => {
      await ctx.step("roteiro", async () => "feito pelo que morreu");
      await ctx.step("cena", async () => {
        process.kill(process.pid, "SIGKILL");
        return new Promise(() => undefined);
      });
    },
  },
});
