import { createHash } from "node:crypto";

/** A consulta do produto, dentro da transação dele. `(sql, params) => client.query(sql, params)` serve. */
// `any` de propósito: o formato da linha é o da tabela, e quem o declara é o tipo de retorno de cada função.
export type Query = (sql: string, params?: unknown[]) => Promise<{ rows: any[]; rowCount: number | null }>;

/** Abre uma transação na organização certa, roda `fn` e confirma; se `fn` lança, desfaz. */
export type Transact = <T>(fn: (q: Query) => Promise<T>) => Promise<T>;

export type Outcome = "applied" | "not_applied" | "unknown";
export type Retry = "never" | "same_key" | "after_fix";

/**
 * Um erro com código estável. `retry` usa o vocabulário comum: `never` encerra a execução sem nova tentativa.
 * `outcome` é o que se sabe do efeito da execução inteira; ausente, a falha fica `unknown`.
 */
export class AutonomyError extends Error {
  readonly code: string;
  readonly retry: Retry;
  readonly outcome: Outcome | undefined;
  constructor(code: string, message: string, retry: Retry = "never", outcome?: Outcome) {
    super(message);
    this.name = "AutonomyError";
    this.code = code;
    this.retry = retry;
    this.outcome = outcome;
  }
}

const invalid = (message: string): AutonomyError => new AutonomyError("invalid_request", message, "after_fix");

export function requireText(name: string, value: string): string {
  if (typeof value !== "string" || value.trim() === "") throw invalid(`${name} must be a non-empty string`);
  return value;
}

/** Inteiro exato em JavaScript e dentro de `bigint`: dinheiro nunca é fração. */
export function requireInteger(name: string, value: number, min: number): number {
  if (!Number.isSafeInteger(value) || value < min) throw invalid(`${name} must be an integer >= ${min}`);
  return value;
}

export const DEFAULT_MAX_HOP = 8;

/** `hop` conta travessias entre produtos: 0 se a origem é daqui; o que decorre de mensagem recebida com `n` leva `n + 1`. */
export function requireHop(hop: number, max: number): number {
  requireInteger("hop", hop, 0);
  if (hop > max) throw new AutonomyError("hop_limit_exceeded", `hop ${hop} is above the limit ${max}`);
  return hop;
}

/**
 * JSON com as chaves em ordem: o mesmo conteúdo dá sempre os mesmos bytes. Recusa o que o JSON
 * trocaria em silêncio (`NaN` vira `null`) e o `U+0000`, que o Postgres não guarda.
 */
export function canonicalJson(value: unknown): string {
  const text = JSON.stringify(value, (_key, item: unknown) => {
    if (typeof item === "number" && !Number.isFinite(item)) throw invalid("content has a number that JSON cannot represent");
    if (typeof item === "string" && item.includes("\u0000")) throw invalid("content has a U+0000 character");
    if (item !== null && typeof item === "object" && !Array.isArray(item)) {
      return Object.fromEntries(Object.entries(item).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
    }
    return item;
  });
  if (text === undefined) throw invalid("content is not JSON");
  return text;
}

export const contentHash = (value: unknown): string => `sha256:${createHash("sha256").update(canonicalJson(value)).digest("hex")}`;

/**
 * Para o que é gravado DEPOIS de um fato (recibo, resultado, erro): tira o `U+0000` e troca o meio
 * emoji (substituto solto, comum em texto cortado) em vez de recusar, em valores e em nomes de campo,
 * porque perder o registro de algo que já aconteceu é pior que perder um caractere.
 */
export const storableText = (text: string): string => text.toWellFormed().replaceAll("\u0000", "");
export const storableJson = (value: unknown): string =>
  JSON.stringify(value ?? null, (_key, item: unknown) => {
    if (typeof item === "string") return storableText(item);
    if (item === null || typeof item !== "object" || Array.isArray(item)) return item;
    return Object.fromEntries(Object.entries(item).map(([key, field]) => [storableText(key), field]));
  }) ?? "null";

export const messageOf = (error: unknown): string => storableText(error instanceof Error ? error.message : String(error));
