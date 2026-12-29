// O que cada produto teria em casa: transação presa à organização e segredo guardado cifrado.
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import type pg from "pg";
import type { Transact } from "../../../src/index.ts";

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

export const hashOf = (secret: string): string => createHash("sha256").update(secret).digest("hex");
export const newToken = (): string => randomBytes(32).toString("base64url");

const keyOf = (password: string): Buffer => createHash("sha256").update(password).digest();

export function seal(password: string, text: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", keyOf(password), iv);
  return Buffer.concat([iv, cipher.update(text, "utf8"), cipher.final(), cipher.getAuthTag()]).toString("base64");
}

export function open(password: string, sealed: string): string {
  const bytes = Buffer.from(sealed, "base64");
  const decipher = createDecipheriv("aes-256-gcm", keyOf(password), bytes.subarray(0, 12), { authTagLength: 16 });
  decipher.setAuthTag(bytes.subarray(-16));
  return Buffer.concat([decipher.update(bytes.subarray(12, -16)), decipher.final()]).toString("utf8");
}
