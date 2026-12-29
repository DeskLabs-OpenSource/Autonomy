import { AutonomyError, canonicalJson, contentHash, messageOf, requireInteger, requireText, storableJson, storableText, type Outcome, type Query, type Transact } from "./shared.ts";

export interface Effect {
  id: string;
  organization_id: string;
  operation: string;
  slot: string | null;
  seq: number | null;
  idempotency_key: string;
  key_created_at: Date;
  /** JSON canônico do que foi enviado; `null` depois de resolvido. */
  body: string | null;
  body_hash: string;
  outcome: Outcome;
  attempts: number;
  flight_token: string | null;
  flight_expires_at: Date | null;
  receipt: unknown;
  reason: string | null;
  resolved_by: "response" | "query" | "person" | null;
  resolved_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

/** O que a chamada concluiu. Só diga `not_applied` quando souber que nada aconteceu; na dúvida, `unknown`. */
export type SendResult = { outcome: "applied"; receipt?: unknown } | { outcome: "not_applied" | "unknown"; reason: string };

/**
 * O que a conferência achou. Não achar só vale como prova quando o receptor garante que grava a chave
 * antes do efeito: é ele quem declara `absence_is_proof`.
 */
export type CheckResult = { found: true; receipt?: unknown } | { found: false; absence_is_proof: boolean };

export interface Attempt {
  idempotency_key: string;
  /** O corpo a enviar. Numa repetição é o gravado na primeira vez, mesmo que quem chama traga outro. */
  body: unknown;
  attempt: number;
}

export interface EffectRequest {
  /** A identidade da operação lógica, dada por quem a pede. Nunca um hash dos argumentos. */
  operation: string;
  body: unknown;
  /** Por quanto tempo a chamada pode estar no ar. Precisa ser maior que o prazo de `send`. */
  flight_seconds?: number;
  now?: Date;
}

export type Begun =
  /** A chave está gravada e a vez é sua: confirme a transação e só então chame. */
  | { action: "send"; effect: Effect; token: string }
  /** Uma tentativa anterior ficou sem resposta. Confira antes de pensar em repetir. */
  | { action: "resolve"; effect: Effect; token: string }
  | { action: "in_progress"; effect: Effect }
  | { action: "done"; effect: Effect };

const DEFAULT_FLIGHT_SECONDS = 120;
const OWN = "organization_id = autonomy.current_organization()";

/**
 * Reserva a operação e grava chave e corpo. Se ela já existe: `applied` devolve o recibo; `unknown`
 * mantém chave e corpo; `not_applied` é tentativa nova, com chave nova, porque o receptor pode ter
 * guardado a recusa sob a antiga.
 */
export async function beginEffect(q: Query, request: EffectRequest & { slot?: string; seq?: number }): Promise<Begun> {
  requireText("operation", request.operation);
  const body = canonicalJson(request.body);
  const seconds = requireInteger("flight_seconds", request.flight_seconds ?? DEFAULT_FLIGHT_SECONDS, 1);
  const now = request.now ?? null;
  const inserted = await q(
    `insert into autonomy.effects (operation, slot, seq, body, body_hash, flight_token, flight_expires_at, key_created_at, created_at, updated_at)
     select $1, $2, $3, $4, $5, gen_random_uuid(), t.now + make_interval(secs => $6), t.now, t.now, t.now
       from (select coalesce($7::timestamptz, clock_timestamp()) as now) t
     on conflict (organization_id, operation) do nothing returning *`,
    [request.operation, request.slot ?? null, request.seq ?? null, body, contentHash(request.body), seconds, now],
  );
  if (inserted.rows[0]) return { action: "send", effect: inserted.rows[0], token: inserted.rows[0].flight_token };

  const locked = await q(
    `select *, flight_expires_at > coalesce($2::timestamptz, clock_timestamp()) as in_flight
       from autonomy.effects where ${OWN} and operation = $1 for update`,
    [request.operation, now],
  );
  const { in_flight: inFlight, ...current } = locked.rows[0] as Effect & { in_flight: boolean | null };
  if (current.outcome === "applied") return { action: "done", effect: current };
  if (inFlight) return { action: "in_progress", effect: current };

  const fresh = current.outcome === "not_applied";
  const taken = await q(
    `update autonomy.effects e
        set flight_token = gen_random_uuid(), flight_expires_at = t.now + make_interval(secs => $2), updated_at = t.now,
            attempts = attempts + case when $3 then 1 else 0 end,
            outcome = 'unknown', resolved_by = null, resolved_at = null, reason = case when $3 then null else reason end,
            idempotency_key = case when $3 then gen_random_uuid() else idempotency_key end,
            key_created_at = case when $3 then t.now else key_created_at end,
            body = case when $3 then $4 else body end,
            body_hash = case when $3 then $5 else body_hash end
       from (select coalesce($6::timestamptz, clock_timestamp()) as now) t
      where e.id = $1 returning e.*`,
    [current.id, seconds, fresh, body, contentHash(request.body), now],
  );
  const effect = taken.rows[0] as Effect;
  return { action: fresh ? "send" : "resolve", effect, token: effect.flight_token! };
}

/**
 * Grava o que se sabe e devolve a linha. `applied` é um fato sobre o mundo e vale mesmo que a vez já
 * seja de outro; `not_applied` e `unknown` falam só da própria tentativa, e exigem o token dela.
 */
export async function settleEffect(
  q: Query,
  effect: Pick<Effect, "id">,
  token: string,
  result: SendResult,
  options: { resolved_by?: "response" | "query"; now?: Date } = {},
): Promise<{ effect: Effect; settled: boolean }> {
  const applied = result.outcome === "applied";
  const { rows } = await q(
    `update autonomy.effects e
        set outcome = $3, receipt = case when $3 = 'applied' then $4::jsonb else receipt end, reason = $5,
            body = case when $3 = 'unknown' then body end,
            resolved_by = case when $3 = 'unknown' then null else $6 end,
            resolved_at = case when $3 = 'unknown' then null else t.now end,
            flight_token = null, flight_expires_at = null, updated_at = t.now
       from (select coalesce($7::timestamptz, clock_timestamp()) as now) t
      where e.id = $1 and e.outcome <> 'applied' and ($3 = 'applied' or e.flight_token = $2) returning e.*`,
    [effect.id, token, result.outcome, applied ? storableJson(result.receipt) : null, applied ? null : storableText(result.reason), options.resolved_by ?? "response", options.now ?? null],
  );
  if (rows[0]) return { effect: rows[0], settled: true };
  const current = await q("select * from autonomy.effects where id = $1", [effect.id]);
  if (!current.rows[0]) throw new AutonomyError("not_found", `effect ${effect.id} not found`);
  return { effect: current.rows[0], settled: false };
}

export interface RunEffectRequest extends EffectRequest {
  slot?: string;
  seq?: number;
  /** Faz a chamada, sempre com a chave e o corpo recebidos. Exceção conta como `unknown`. */
  send: (attempt: Attempt) => Promise<SendResult>;
  /** Pergunta ao receptor se a chave (ou o fato) já existe. Nunca repete o efeito. */
  check?: (attempt: Attempt) => Promise<CheckResult>;
  /**
   * Por quantos segundos o receptor declara que a mesma chave com o mesmo corpo não repete o efeito.
   * Ausente: ele não declara, e a operação incerta nunca é repetida.
   */
  key_ttl_seconds?: number;
  /** Grava o fato do produto na mesma transação do recibo. Roda uma vez, quando o efeito passa a `applied`. */
  on_applied?: (q: Query, effect: Effect) => Promise<void>;
}

export interface EffectResult {
  outcome: Outcome;
  effect: Effect;
  /** Outra chamada desta operação está no ar: nada foi feito aqui. */
  in_progress: boolean;
  /** Já estava aplicado antes desta chamada. */
  deduplicated: boolean;
  /** `false`: o corpo pedido agora não é o que foi enviado. O resultado fala do enviado. */
  same_body: boolean;
}

/**
 * O caminho inteiro: grava a chave e confirma, chama, grava o recibo. Se uma tentativa anterior ficou
 * sem resposta, confere primeiro, e só repete se a ausência for prova ou se o receptor respeitar a chave.
 */
export async function runEffect(tx: Transact, request: RunEffectRequest): Promise<EffectResult> {
  const requestedHash = contentHash(request.body);
  const now = request.now === undefined ? {} : { now: request.now };
  const answer = (effect: Effect, extra: Partial<EffectResult> = {}): EffectResult => ({
    outcome: effect.outcome,
    effect,
    in_progress: false,
    deduplicated: false,
    same_body: effect.body_hash === requestedHash,
    ...extra,
  });

  const begun = await tx((q) => beginEffect(q, request));
  if (begun.action === "done") return answer(begun.effect, { deduplicated: true });
  if (begun.action === "in_progress") return answer(begun.effect, { in_progress: true });

  const { effect, token } = begun;
  const attempt: Attempt = { idempotency_key: effect.idempotency_key, body: JSON.parse(effect.body!), attempt: effect.attempts };
  const settle = (result: SendResult, resolved_by: "response" | "query"): Promise<EffectResult> =>
    tx(async (q) => {
      const settled = await settleEffect(q, effect, token, result, { resolved_by, ...now });
      if (settled.settled && settled.effect.outcome === "applied") await request.on_applied?.(q, settled.effect);
      return answer(settled.effect);
    });
  // Conferência que falha não prova nada: vale o mesmo que não ter conferido.
  const check = async (): Promise<CheckResult> => {
    try {
      return (await request.check?.(attempt)) ?? { found: false, absence_is_proof: false };
    } catch {
      return { found: false, absence_is_proof: false };
    }
  };

  if (begun.action === "resolve") {
    const checked = await check();
    if (checked.found) return settle({ outcome: "applied", receipt: checked.receipt }, "query");
    const keyAgeSeconds = (effect.updated_at.getTime() - effect.key_created_at.getTime()) / 1000;
    const keyHonored = request.key_ttl_seconds !== undefined && keyAgeSeconds < request.key_ttl_seconds;
    if (!checked.absence_is_proof && !keyHonored) {
      return settle({ outcome: "unknown", reason: effect.reason ?? "no answer from a previous attempt" }, "query");
    }
    // Repete com a MESMA chave mesmo quando a ausência está provada: a prova vale até o instante da
    // consulta, e a primeira chamada ainda pode chegar.
    await tx((q) => q("update autonomy.effects set attempts = attempts + 1 where id = $1", [effect.id]));
    attempt.attempt += 1;
  }

  let result: SendResult;
  try {
    result = await request.send(attempt);
  } catch (error) {
    result = { outcome: "unknown", reason: messageOf(error) };
  }
  if (result.outcome === "unknown") {
    // Logo após a perda, só o achado vale: a chamada ainda pode estar a caminho do receptor.
    const checked = await check();
    if (checked.found) return settle({ outcome: "applied", receipt: checked.receipt }, "query");
  }
  return settle(result, "response");
}

/**
 * O nome da operação quando quem pede não tem identidade própria (uma frase numa conversa). Pedir de
 * novo a mesma coisa enquanto a última está incerta, ou no ar, é a mesma operação; qualquer outro
 * pedido é novo. Por isso sexta, segunda e sexta de novo são três operações.
 */
export async function operationFor(q: Query, slot: string, body: unknown): Promise<{ operation: string; slot: string; seq: number }> {
  requireText("slot", slot);
  const { rows } = await q(`select seq, outcome, body_hash from autonomy.effects where ${OWN} and slot = $1 order by seq desc limit 1`, [slot]);
  const last = rows[0] as Pick<Effect, "seq" | "outcome" | "body_hash"> | undefined;
  const same = last !== undefined && last.outcome === "unknown" && last.body_hash === contentHash(body);
  const seq = last === undefined ? 1 : same ? last.seq! : last.seq! + 1;
  return { operation: `${slot}#${seq}`, slot, seq };
}

/** Os efeitos sem desfecho conhecido e sem ninguém cuidando agora: o que uma tela de pendências mostra. */
export async function listUnknownEffects(q: Query, options: { limit?: number; now?: Date } = {}): Promise<Effect[]> {
  const { rows } = await q(
    `select * from autonomy.effects
      where ${OWN} and outcome = 'unknown' and (flight_expires_at is null or flight_expires_at <= coalesce($1::timestamptz, clock_timestamp()))
      order by updated_at limit $2`,
    [options.now ?? null, options.limit ?? 100],
  );
  return rows;
}

/** Uma pessoa olhou no outro lado e diz o que aconteceu. Não vale com uma chamada no ar. */
export async function resolveEffect(
  q: Query,
  input: { operation: string; outcome: "applied" | "not_applied"; by: string; reason: string; receipt?: unknown; now?: Date },
): Promise<Effect | null> {
  const { rows } = await q(
    `update autonomy.effects e
        set outcome = $2, reason = $3, receipt = $4::jsonb, body = null, resolved_by = 'person', resolved_at = t.now,
            flight_token = null, flight_expires_at = null, updated_at = t.now
       from (select coalesce($5::timestamptz, clock_timestamp()) as now) t
      where ${OWN} and operation = $1 and outcome = 'unknown' and (flight_expires_at is null or flight_expires_at <= t.now)
      returning e.*`,
    [input.operation, input.outcome, `${requireText("by", input.by)}: ${requireText("reason", input.reason)}`, input.receipt === undefined ? null : storableJson(input.receipt), input.now ?? null],
  );
  return rows[0] ?? null;
}
