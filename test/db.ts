import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import pg from "pg";
import type { Query, Transact } from "../src/shared.ts";

const ADMIN_URL = process.env.TEST_DATABASE_URL;
if (!ADMIN_URL) throw new Error("TEST_DATABASE_URL is required: a superuser URL of a disposable Postgres. The tests create and drop their own databases");

export type Module = "effects" | "executions" | "approvals" | "budget" | "events";

export interface TestDb {
  /** O papel de aplicação, sem BYPASSRLS, na organização dada. */
  forOrganization: (organizationId: string) => Transact;
  /** O papel de sistema, com BYPASSRLS e sem organização. */
  system: Transact;
  /** O dono do banco, para conferir e preparar cenário. */
  admin: Query;
  url: (role: "app" | "system") => string;
  close: () => Promise<void>;
}

const withClient = async <T>(url: string, fn: (client: pg.Client) => Promise<T>): Promise<T> => {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.end();
  }
};

export function transact(pool: pg.Pool, organizationId?: string): Transact {
  return async (fn) => {
    const client = await pool.connect();
    try {
      await client.query("begin");
      if (organizationId) await client.query("select set_config('app.organization_id', $1, true)", [organizationId]);
      const result = await fn((sql, params) => client.query(sql, params));
      await client.query("commit");
      return result;
    } catch (error) {
      await client.query("rollback");
      throw error;
    } finally {
      client.release();
    }
  };
}

/** Um banco novo só com o SQL dos módulos pedidos: módulo que dependa de outro quebra aqui. */
export async function createTestDb(modules: Module[]): Promise<TestDb> {
  const name = `autonomy_test_${randomBytes(6).toString("hex")}`;
  const urlFor = (user?: string): string => {
    const url = new URL(ADMIN_URL!);
    url.pathname = `/${name}`;
    if (user) {
      url.username = user;
      url.password = "autonomy-test";
    }
    return url.toString();
  };
  await withClient(ADMIN_URL!, async (admin) => {
    // Papéis e `create database` são do servidor inteiro, e os arquivos de teste rodam em paralelo.
    await admin.query("select pg_advisory_lock(727301)");
    await admin.query(`create database ${name}`);
    await withClient(urlFor(), async (db) => {
      for (const module of modules) await db.query(readFileSync(new URL(`../sql/${module}.sql`, import.meta.url), "utf8"));
      await db.query(`do $$ begin
        if not exists (select from pg_roles where rolname = 'autonomy_test_app') then
          create role autonomy_test_app login nosuperuser nobypassrls noinherit password 'autonomy-test';
          create role autonomy_test_system login nosuperuser bypassrls noinherit password 'autonomy-test';
        end if;
        grant autonomy_app to autonomy_test_app, autonomy_test_system with inherit true;
      end $$`);
    });
  });
  const pool = (url: string): pg.Pool => new pg.Pool({ connectionString: url, max: 20 });
  const [app, system, admin] = [pool(urlFor("autonomy_test_app")), pool(urlFor("autonomy_test_system")), pool(urlFor())];
  return {
    forOrganization: (organizationId) => transact(app, organizationId),
    system: transact(system),
    admin: (sql, params) => admin.query(sql, params),
    url: (role) => urlFor(`autonomy_test_${role}`),
    async close() {
      await Promise.all([app.end(), system.end(), admin.end()]);
      // Sem `force`: `pool.end` volta antes de o servidor soltar a conexão, e derrubá-la ali vira erro no teste. O
      // `drop` comum espera até 5 s por elas, e falha se alguma conexão ficou aberta de verdade.
      await withClient(ADMIN_URL!, (client) => client.query(`drop database if exists ${name}`));
    },
  };
}

/**
 * Espera alguma conexão deste banco ficar presa numa trava. É como um teste sabe que o outro lado já
 * chegou ao ponto de disputa, sem depender da pressa da máquina.
 */
export async function untilBlocked(db: TestDb): Promise<"bloqueado"> {
  for (;;) {
    const { rows } = await db.admin("select 1 from pg_locks join pg_stat_activity using (pid) where not granted and datname = current_database()");
    if (rows.length > 0) return "bloqueado";
    await sleep(20);
  }
}

export const newOrganization = (): string => randomUUID();
export const seconds = (from: Date, amount: number): Date => new Date(from.getTime() + amount * 1000);
