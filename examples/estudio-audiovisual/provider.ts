// O provedor de mídia: o contrato que o estúdio exige, o adaptador HTTP e um provedor simulado.
// Um provedor real (Higgsfield, por exemplo) entraria como outro `MediaProvider`. Nenhum endpoint real
// é chamado nem suposto aqui: antes de escrever esse adaptador, leia no contrato do provedor se ele
// respeita chave e se permite consultar por ela. Sem as duas coisas, resposta perdida fica `unknown`.
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import type { Attempt, CheckResult, SendResult } from "../../src/index.ts";

export type MediaKind = "narration" | "image" | "edit";
/** Preço de tabela, em centavos. O gasto real vem no recibo. */
export const PRICES: Record<MediaKind, number> = { narration: 20, image: 30, edit: 40 };

export interface MediaProvider {
  /** Por quanto tempo a mesma chave com o mesmo corpo não gera outra mídia. */
  key_ttl_seconds: number;
  /** Gera e cobra. `not_applied` só se nada foi gerado: `unavailable` pode ser repetido, `refused` não. */
  generate(attempt: Attempt): Promise<SendResult>;
  /** Procura pela chave. A chave é guardada junto da geração, então não achar é prova. */
  find(attempt: Attempt): Promise<CheckResult>;
}

export const httpProvider = (url: string, timeout_ms = 3000): MediaProvider => ({
  key_ttl_seconds: 86_400,
  async generate({ idempotency_key, body }) {
    const response = await fetch(`${url}/jobs/${idempotency_key}`, { method: "PUT", body: JSON.stringify(body), signal: AbortSignal.timeout(timeout_ms) });
    if (response.status === 200) return { outcome: "applied", receipt: await response.json() };
    if (response.status === 503) return { outcome: "not_applied", reason: "unavailable", retryable: true };
    if (response.status === 422) return { outcome: "not_applied", reason: "refused" };
    return { outcome: "unknown", reason: `HTTP ${response.status}` };
  },
  async find({ idempotency_key }) {
    const response = await fetch(`${url}/jobs/${idempotency_key}`, { signal: AbortSignal.timeout(timeout_ms) });
    if (response.status === 200) return { found: true, receipt: await response.json() };
    return { found: false, absence_is_proof: response.status === 404 };
  },
});

/** `lose_response` gera, cobra e derruba a conexão; `unavailable` e `refused` respondem sem gerar. */
export type Fault = "lose_response" | "unavailable" | "refused";
export interface Job {
  asset_id: string;
  cost: number;
  kind: MediaKind;
}

export async function startSimulatedProvider() {
  const jobs = new Map<string, Job>();
  const simulated = {
    url: "",
    jobs,
    /** Cada pedido de geração que chegou, inclusive os que falharam. */
    requests: [] as { key: string; kind: MediaKind }[],
    /** O que fazer nos próximos pedidos, em ordem. `null` é comportar-se bem. */
    faults: [] as (Fault | null)[],
    /** Falha em todos, depois de esgotada a lista. */
    always: null as Fault | null,
    /** Fora do ar para tudo, até para a consulta. */
    down: false,
    prices: { ...PRICES },
    /** Roda depois do efeito e antes da resposta. */
    onEffect: undefined as ((job: Job) => Promise<void> | void) | undefined,
    close: () => new Promise((resolve) => (server.close(resolve), server.closeAllConnections())),
  };
  const server = createServer(async (request, response) => {
    const key = request.url!.replace("/jobs/", "");
    const send = (status: number, value?: unknown) => response.writeHead(status, { "content-type": "application/json" }).end(value && JSON.stringify(value));
    if (request.method === "GET" && simulated.down) return send(503);
    if (request.method === "GET") return jobs.has(key) ? send(200, jobs.get(key)) : send(404);
    let body = "";
    for await (const chunk of request) body += chunk;
    const kind = JSON.parse(body).kind as MediaKind;
    simulated.requests.push({ key, kind });
    const fault = simulated.down ? "unavailable" : (simulated.faults.shift() ?? simulated.always);
    if (fault === "unavailable") return send(503);
    if (fault === "refused") return send(422);
    if (!jobs.has(key)) {
      jobs.set(key, { asset_id: `midia-${randomUUID().slice(0, 8)}`, cost: simulated.prices[kind], kind });
      await simulated.onEffect?.(jobs.get(key)!);
    }
    if (fault === "lose_response") return request.socket.destroy();
    return send(200, jobs.get(key));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  simulated.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return simulated;
}
export type SimulatedProvider = Awaited<ReturnType<typeof startSimulatedProvider>>;
