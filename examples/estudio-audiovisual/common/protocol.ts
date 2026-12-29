// O DeskLabs Protocol 0.1.0 no fio: validação pelos schemas copiados em vendor/, erro, assinatura e o
// recorte do MCP que o demonstrador usa (tools/call e tools/list por HTTP, sem sessão).
// Os dois produtos importam este arquivo para o exemplo ficar curto. Entre eles só passa HTTP.
import { randomUUID } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { Ajv2020 } from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import { Webhook } from "standardwebhooks";

export type Json = Record<string, any>;

export const VERSION = "0.1.0";
export const MAX_HOP = 5;
export const CONTEXT = "desklabs.protocol/context";
export const RECEIPT = "desklabs.protocol/receipt";
export const ERROR = "desklabs.protocol/error";
const URN = "urn:desklabs:protocol:0.1:";

const SCHEMAS = new URL("../vendor/protocol-0.1.0/schemas/", import.meta.url);
const read = (file: string): Json => JSON.parse(readFileSync(new URL(file, SCHEMAS), "utf8"));
const ajv = new Ajv2020({ allErrors: true, strictRequired: false, strictTypes: false });
(addFormats as unknown as (ajv: Ajv2020) => void)(ajv);
for (const file of readdirSync(SCHEMAS, { recursive: true }) as string[]) if (file.endsWith(".schema.json")) ajv.addSchema(read(file));
const codes = new Map<string, Json>(read("errors/codes.json").codes.map((one: Json) => [one.code, one]));

/** O que o valor tem de errado diante do schema; vazio quando é válido. */
export function violations(schema: string, value: unknown): string[] {
  const validate = ajv.getSchema(URN + schema)!;
  return validate(value) ? [] : validate.errors!.map((error) => `${error.instancePath || "/"} ${error.message}`);
}

/** Em 0.y a linha é 0.y; a partir de 1.0, o número maior. */
const lineOf = (version: unknown): string => {
  const [major, minor] = String(version).split(".");
  return major === "0" ? `0.${minor}` : major!;
};
export const speaks = (compatible: string[], version: unknown): boolean => compatible.some((one) => lineOf(one) === lineOf(version));

export function problem(code: string, detail: string): Json {
  const { status, retry, outcome } = codes.get(code)!;
  return { type: `${URN}error:${code}`, title: code, status, code, retry, outcome, detail };
}
export const refuse = (code: string, detail = code): Json => ({ isError: true, content: [{ type: "text", text: detail }], _meta: { [ERROR]: problem(code, detail) } });
export const answer = (value: Json): Json => ({ structuredContent: value, content: [{ type: "text", text: JSON.stringify(value) }] });

export const sign = (secret: string, id: string, body: string, date = new Date()): Record<string, string> => ({
  "content-type": "application/cloudevents+json; charset=utf-8",
  "webhook-id": id,
  "webhook-timestamp": String(Math.floor(date.getTime() / 1000)),
  "webhook-signature": new Webhook(secret).sign(id, date, body),
});
export function signatureHolds(secret: string, headers: Record<string, string>, body: string): boolean {
  try {
    new Webhook(secret).verify(body, headers);
    return true;
  } catch {
    return false;
  }
}

/** Chama uma ferramenta do outro produto. `{ httpStatus }` quando a credencial foi recusada. */
export type CallTool = (name: string, args: Json, options?: { meta?: Json; headers?: Record<string, string> }) => Promise<Json>;

/** Não veio resposta que preste. `sent: false` só quando se sabe que o pedido não saiu daqui. */
export class PeerError extends Error {
  readonly sent: boolean;
  constructor(sent: boolean, message: string) {
    super(message);
    this.sent = sent;
  }
}
const NOT_SENT = new Set(["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN"]);

export const connect = (url: string, token: string, timeout_ms = 5000): CallTool => async (name, args, { meta = {}, headers = {} } = {}) => {
  try {
    const response = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json", authorization: `Bearer ${token}`, ...headers },
      body: JSON.stringify({ jsonrpc: "2.0", id: randomUUID(), method: "tools/call", params: { name, arguments: args, _meta: meta } }),
      signal: AbortSignal.timeout(timeout_ms),
    });
    if (response.status === 401 || response.status === 403) return { httpStatus: response.status };
    if (!response.ok) throw new PeerError(true, `HTTP ${response.status}`);
    const { result, error } = (await response.json()) as Json;
    if (result) return result;
    // Pedido malformado ou ferramenta inexistente não chegam a rodar; o resto não se sabe.
    if (error && error.code <= -32600 && error.code >= -32602) return { isError: true, content: [{ type: "text", text: error.message }] };
    throw new PeerError(true, error?.message ?? "answer without result");
  } catch (error) {
    if (error instanceof PeerError) throw error;
    const cause = (error as { cause?: { code?: string } }).cause?.code ?? "";
    throw new PeerError(!NOT_SENT.has(cause), `${(error as Error).message} ${cause}`.trim());
  }
};

export interface Routes {
  tools: Json[];
  /** `token` é o da credencial, ainda não conferido. Devolve o resultado do MCP ou `{ httpStatus }`. */
  call: (token: string, name: string, args: Json, meta: Json, idempotencyKey: string | undefined) => Promise<Json>;
  /** Recebe os bytes de um evento e devolve o status. Ausente: o produto não recebe eventos. */
  event?: (linkId: string, headers: Record<string, string>, body: string) => Promise<number>;
}

const MAX_BODY_BYTES = 65_536;
async function bodyOf(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    if ((size += chunk.length) > MAX_BODY_BYTES) throw new Error("body too large");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

export async function serve(routes: Routes, port = 0): Promise<{ server: Server; url: string }> {
  const handle = async (request: IncomingMessage): Promise<{ status: number; body?: Json }> => {
    if (request.method !== "POST") return { status: 405 };
    const headers = request.headers as Record<string, string>;
    const link = request.url!.match(/^\/events\/([0-9a-f-]{36})$/)?.[1];
    if (link && routes.event) return { status: await routes.event(link, headers, await bodyOf(request)) };
    if (request.url !== "/mcp") return { status: 404 };

    let rpc: Json;
    try {
      rpc = JSON.parse(await bodyOf(request));
    } catch {
      return { status: 400 };
    }
    const reply = (part: Json) => ({ status: 200, body: { jsonrpc: "2.0", id: rpc.id ?? null, ...part } });
    const token = headers.authorization?.match(/^Bearer (.+)$/)?.[1];
    if (!token) return { status: 401 };
    if (rpc.method === "tools/list") return reply({ result: { tools: routes.tools } });
    if (rpc.method !== "tools/call") return reply({ error: { code: -32601, message: "Method not found" } });
    const { name, arguments: args = {}, _meta: meta = {} } = rpc.params ?? {};
    if (!routes.tools.some((tool) => tool.name === name)) return reply({ error: { code: -32602, message: `Unknown tool: ${name}` } });
    const result = await routes.call(token, name, args, meta, headers["idempotency-key"]);
    return result.httpStatus ? { status: result.httpStatus } : reply({ result });
  };
  const server = createServer((request, response) => {
    handle(request)
      // 500 é o que diz a verdade: quem chama trata como "não se sabe" e consulta o recibo.
      .catch((error) => (console.error(error), { status: 500, body: undefined }))
      .then(({ status, body }) => response.writeHead(status, { "content-type": "application/json" }).end(body && JSON.stringify(body)));
  });
  await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));
  return { server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}
