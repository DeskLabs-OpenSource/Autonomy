// Monta o cenário do demonstrador e das avaliações: dois bancos, o processo do Mural, o provedor
// simulado e o vínculo feito pelas pessoas dos dois lados.
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { createTestDb, type TestDb } from "../../test/db.ts";
import type { Query, Transact } from "../../src/index.ts";
import type { MuralDeps } from "./mural/mural.ts";
import { createLink, setEventsUrl } from "./mural/mural.ts";
import { acceptLink, type EstudioDeps } from "./estudio/estudio.ts";
import { httpProvider } from "./provider.ts";

const sqlOf = (file: string): string => readFileSync(new URL(file, import.meta.url), "utf8");
async function install(db: TestDb, schema: string, file: string): Promise<void> {
  await db.admin(sqlOf(file));
  await db.admin(`grant usage on schema ${schema} to autonomy_test_app, autonomy_test_system;
    grant select, insert, update on all tables in schema ${schema} to autonomy_test_app, autonomy_test_system`);
}
export async function estudioDb(): Promise<TestDb> {
  const db = await createTestDb(["events", "budget", "approvals", "executions", "effects"]);
  await db.admin(sqlOf("../../sql/executions-events.sql"));
  await install(db, "estudio", "estudio/estudio.sql");
  return db;
}
/** Outro banco, sem nada da Autonomy. Crie depois do primeiro, que é quem cria os papéis no servidor. */
export async function muralDb(): Promise<TestDb> {
  const db = await createTestDb([]);
  await install(db, "mural", "mural/mural.sql");
  return db;
}

export const until = async <T>(what: string, read: () => Promise<T | null | undefined | false>, ms = 40_000): Promise<T> => {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(50)) {
    const value = await read();
    if (value) return value;
  }
  throw new Error(`esperei ${ms / 1000} s e não aconteceu: ${what}`);
};

export interface Running {
  url: string;
  child: ChildProcess;
  /** SIGKILL: o processo não tem chance de arrumar nada. */
  kill: () => Promise<void>;
}
/** Sobe `main.ts` de um dos produtos. Só recebe o ambiente que lhe cabe: nem o banco do outro, nem o de administração. */
export async function start(product: "estudio" | "mural", env: Record<string, string>): Promise<Running> {
  const child = spawn(process.execPath, [fileURLToPath(new URL(`${product}/main.ts`, import.meta.url))], { env: { PATH: process.env.PATH!, ...env }, stdio: ["pipe", "pipe", "inherit"] });
  const died = new Promise<void>((resolve) => child.once("exit", () => resolve()));
  const url = await Promise.race([
    new Promise<string>((resolve) => createInterface({ input: child.stdout! }).once("line", resolve)),
    died.then(() => Promise.reject(new Error(`${product} morreu na partida`))),
  ]);
  return { url, child, kill: async () => (child.kill("SIGKILL"), died) };
}
export const processEnv = (db: TestDb, deps: { installation_id: string; key: string }): Record<string, string> => ({
  APP_URL: db.url("app"), SYSTEM_URL: db.url("system"), INSTALLATION_ID: deps.installation_id, SECRET_KEY: deps.key,
});

export const depsOf = (db: TestDb): { system: Transact; forOrganization: (id: string) => Transact; installation_id: string; key: string } => ({
  system: db.system, forOrganization: db.forOrganization, installation_id: randomUUID(), key: randomUUID(),
});
export const estudioDeps = (db: TestDb, providerUrl: string): EstudioDeps => ({ ...depsOf(db), provider: httpProvider(providerUrl) });

/** As duas pessoas fazem o vínculo: a do Mural cria, a do estúdio aceita, a do Mural cola o endereço dos eventos. */
export async function link(estudio: EstudioDeps, mural: MuralDeps, organizations: { estudio: string; mural: string }, urls: { estudio: string; mural: string }, granted = ["posts.publish", "posts.published"]) {
  const offered = await createLink(mural, organizations.mural, granted);
  const accepted = await acceptLink(estudio, organizations.estudio, { url: `${urls.mural}/mcp`, ...offered });
  await setEventsUrl(mural, organizations.mural, offered.link_id, `${urls.estudio}/events/${accepted.link_id}`);
  return { mural: offered, estudio: accepted };
}

/** Uma rede que entrega o pedido e perde a resposta. O outro produto não sabe de nada. */
export async function lossyNetwork(target: string) {
  const network = {
    url: "",
    /** Ferramentas cuja próxima resposta some. */
    lose: [] as string[],
    /** As ferramentas chamadas, em ordem. */
    calls: [] as string[],
    close: () => new Promise((resolve) => (server.close(resolve), server.closeAllConnections())),
  };
  const server = createServer(async (request: IncomingMessage, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    const tool = JSON.parse(body).params.name as string;
    network.calls.push(tool);
    const { host: _host, connection: _connection, "content-length": _length, ...headers } = request.headers as Record<string, string>;
    try {
      const answered = await fetch(target + request.url, { method: "POST", headers, body });
      const text = await answered.text();
      if (network.lose[0] === tool) return network.lose.shift(), void request.socket.destroy();
      response.writeHead(answered.status, { "content-type": "application/json" }).end(text);
    } catch {
      request.socket.destroy();
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  network.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return network;
}

export const one = async (q: Query, sql: string, params: unknown[] = []): Promise<any> => (await q(sql, params)).rows[0];
