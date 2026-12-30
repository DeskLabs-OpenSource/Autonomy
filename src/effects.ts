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
  /** Uma tentativa com esta chave ficou sem resposta: recusa da seguinte não encerra a operação. */
  in_doubt: boolean;
  /** Até quando o receptor ainda pode começar o que já foi enviado; `null` se ele não garante prazo. */
  expires_at: Date | null;
  outcome: Outcome;
  attempts: number;
  flight_token: string | null;
  flight_expires_at: Date | null;
  receipt: unknown;
  reason: string | null;
  resolved_by: "response" | "query" | "person" | null;
  resolved_at: Date | null;
  on_applied_at: Date | null;
  /**
   * O que se soube de outra chave desta operação, em ordem; vale a última linha de cada chave. Só existe
   * quando uma pessoa disse `not_applied` e a primeira tentativa respondeu depois. Outra chave com
   * `applied` quer dizer que o efeito saiu duas vezes: mostre a uma pessoa.
   */
  other_keys: { idempotency_key: string; outcome: Outcome; receipt?: unknown; reason?: string }[];
  created_at: Date;
  updated_at: Date;
}

export interface NotApplied {
  outcome: "not_applied";
  reason: string;
  /**
   * O receptor guardou a recusa sob a chave (no Protocol, recibo `rejected`): ela vale para todas as
   * tentativas, até para a que ainda esteja a caminho. Conexão recusada, 429 e 503 não são isto.
   */
  key_spent?: boolean;
  /** Vale pedir de novo depois (fora do ar, limite). `ctx.effect` repete em vez de guardar a recusa. */
  retryable?: boolean;
}

/**
 * O que ESTA chamada concluiu. Só diga `not_applied` quando souber que ela não fez **e não vai fazer** nada: um
 * pedido que ainda pode estar numa fila do outro lado é `unknown`, como toda dúvida.
 */
export type SendResult = { outcome: "applied"; receipt?: unknown } | NotApplied | { outcome: "unknown"; reason: string };

/**
 * O que a conferência achou. Não achar só vale como prova quando o receptor garante que grava a chave
 * antes do efeito: é ele quem declara `absence_is_proof`. E vale para o instante da consulta: autoriza
 * repetir com a mesma chave, e só apaga a dúvida depois de vencido o prazo enviado (`expiry_honored`).
 */
export type CheckResult = { found: true; receipt?: unknown } | { found: false; absence_is_proof: boolean };

export interface Attempt {
  idempotency_key: string;
  /** O corpo a enviar. Numa repetição é o gravado na primeira vez, mesmo que quem chama traga outro. */
  body: unknown;
  attempt: number;
  /** Até quando esperamos por esta tentativa. Mande ao receptor, se ele aceita um prazo para começar. */
  expires_at: Date;
}

export interface EffectRequest {
  /** A identidade da operação lógica, dada por quem a pede. Nunca um hash dos argumentos. */
  operation: string;
  body: unknown;
  /** Por quanto tempo a chamada pode estar no ar. Precisa ser maior que o prazo de `send`. */
  flight_seconds?: number;
  /**
   * O receptor recusa o pedido que chegar depois de `attempt.expires_at`, e `send` o envia. É o que permite
   * encerrar a dúvida: vencido o prazo, uma ausência que é prova diz que nada mais vai acontecer.
   */
  expiry_honored?: boolean;
  now?: Date;
}

export type Begun =
  /** A chave está gravada e a vez é sua: confirme a transação e só então chame. */
  | { action: "send"; effect: Effect; token: string; new_body: boolean }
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
    `insert into autonomy.effects (operation, slot, seq, body, body_hash, flight_token, flight_expires_at, expires_at, key_created_at, created_at, updated_at)
     select $1, $2, $3, $4, $5, gen_random_uuid(), t.now + make_interval(secs => $6), case when $8 then t.now + make_interval(secs => $6) end, t.now, t.now, t.now
       from (select coalesce($7::timestamptz, clock_timestamp()) as now) t
     on conflict (organization_id, operation) do nothing returning *`,
    [request.operation, request.slot ?? null, request.seq ?? null, body, contentHash(request.body), seconds, now, request.expiry_honored ?? false],
  );
  if (inserted.rows[0]) return { action: "send", effect: inserted.rows[0], token: inserted.rows[0].flight_token, new_body: true };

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
            in_doubt = not $3, expires_at = case when not $3 then expires_at when $7 then t.now + make_interval(secs => $2) end,
            outcome = 'unknown', resolved_by = null, resolved_at = null, reason = case when $3 then null else reason end,
            idempotency_key = case when $3 then gen_random_uuid() else idempotency_key end,
            key_created_at = case when $3 then t.now else key_created_at end,
            body = case when $3 then $4 else body end,
            body_hash = case when $3 then $5 else body_hash end
       from (select coalesce($6::timestamptz, clock_timestamp()) as now) t
      where e.id = $1 returning e.*`,
    [current.id, seconds, fresh, body, contentHash(request.body), now, request.expiry_honored ?? false],
  );
  const effect = taken.rows[0] as Effect;
  if (!fresh) return { action: "resolve", effect, token: effect.flight_token! };
  return { action: "send", effect, token: effect.flight_token!, new_body: effect.body_hash !== current.body_hash };
}

/**
 * Grava o que se sabe e devolve a linha. `applied` é um fato sobre o mundo e vale mesmo que a vez já
 * seja de outro, com a chave que o causou; `not_applied` e `unknown` falam só da própria tentativa, e
 * exigem o token dela. Por isso `not_applied` depois de uma tentativa sem resposta fica `unknown`, com a
 * mesma chave, a não ser que o receptor tenha gasto a chave na recusa (`key_spent`).
 */
export async function settleEffect(
  q: Query,
  effect: Pick<Effect, "id" | "idempotency_key" | "body_hash">,
  token: string,
  result: SendResult,
  options: { resolved_by?: "response" | "query"; now?: Date } = {},
): Promise<{ effect: Effect; settled: boolean }> {
  const applied = result.outcome === "applied";
  const { rows } = await q(
    `with t as (
       select id, coalesce($7::timestamptz, clock_timestamp()) as now, case when $3 = 'not_applied' and in_doubt and not $8 then 'unknown' else $3 end as outcome
         from autonomy.effects
        where id = $1 and outcome <> 'applied' and ($3 = 'applied' or flight_token = $2) for update)
     update autonomy.effects e
        set outcome = t.outcome, receipt = case when t.outcome = 'applied' then $4::jsonb else receipt end, reason = $5,
            body = case when t.outcome = 'unknown' then body end,
            resolved_by = case when t.outcome = 'unknown' then null else $6 end,
            resolved_at = case when t.outcome = 'unknown' then null else t.now end,
            other_keys = case when idempotency_key = $9 then other_keys else other_keys || jsonb_build_object('idempotency_key', idempotency_key, 'outcome', e.outcome) end,
            idempotency_key = $9, body_hash = $10,
            flight_token = null, flight_expires_at = null, updated_at = t.now
       from t where e.id = t.id returning e.*`,
    [
      effect.id, token, result.outcome, applied ? storableJson(result.receipt) : null, applied ? null : storableText(result.reason), options.resolved_by ?? "response", options.now ?? null,
      result.outcome === "not_applied" && result.key_spent === true, effect.idempotency_key, effect.body_hash,
    ],
  );
  if (rows[0]) return { effect: rows[0], settled: true };
  // Aplicada por outra chave: o que se soube desta não some.
  await q("update autonomy.effects set other_keys = other_keys || $3::jsonb where id = $1 and outcome = 'applied' and idempotency_key <> $2", [effect.id, effect.idempotency_key, storableJson({ idempotency_key: effect.idempotency_key, ...result })]);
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
  /**
   * Autoriza este conteúdo, na transação que grava a chave: é o lugar de `consumeApproval`. Se lança, nada
   * foi gravado nem enviado. Roda uma vez por conteúdo, e não de novo quando o mesmo é repetido.
   */
  authorize?: (q: Query, effect: Effect) => Promise<void>;
  /**
   * Grava o fato do produto na mesma transação do recibo, uma vez. Se foi uma pessoa que disse que aplicou,
   * roda na primeira chamada seguinte desta operação, e o recibo é o que ela informou (`null` se nenhum).
   */
  on_applied?: (q: Query, effect: Effect) => Promise<void>;
}

export interface EffectResult {
  outcome: Outcome;
  effect: Effect;
  /** Outra chamada desta operação está no ar: nada foi feito aqui. */
  in_progress: boolean;
  /** Já estava aplicado antes desta chamada. */
  deduplicated: boolean;
  /** Nada foi feito, e quem chamou disse que vale pedir de novo. */
  retryable: boolean;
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
    retryable: false,
    same_body: effect.body_hash === requestedHash,
    ...extra,
  });

  /** Marca e grava o fato juntos: de duas chamadas, uma roda `on_applied`. */
  const recordFact = async (q: Query, effect: Effect): Promise<void> => {
    if (!request.on_applied || effect.on_applied_at !== null) return;
    const marked = await q("update autonomy.effects set on_applied_at = clock_timestamp() where id = $1 and on_applied_at is null", [effect.id]);
    if (marked.rowCount) await request.on_applied(q, effect);
  };

  const begun = await tx(async (q) => {
    const one = await beginEffect(q, request);
    if (one.action === "send" && one.new_body) await request.authorize?.(q, one.effect);
    if (one.action === "done") await recordFact(q, one.effect);
    return one;
  });
  if (begun.action === "done") return answer(begun.effect, { deduplicated: true });
  if (begun.action === "in_progress") return answer(begun.effect, { in_progress: true });

  const { effect, token } = begun;
  const attempt: Attempt = { idempotency_key: effect.idempotency_key, body: JSON.parse(effect.body!), attempt: effect.attempts, expires_at: effect.flight_expires_at! };
  const settle = (result: SendResult, resolved_by: "response" | "query"): Promise<EffectResult> =>
    tx(async (q) => {
      const settled = await settleEffect(q, effect, token, result, { resolved_by, ...now });
      if (settled.settled && settled.effect.outcome === "applied") await recordFact(q, settled.effect);
      return answer(settled.effect, {
        in_progress: !settled.settled && settled.effect.flight_token !== null,
        retryable: settled.effect.outcome === "not_applied" && result.outcome === "not_applied" && result.retryable === true,
      });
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
    // consulta, e a primeira chamada ainda pode chegar. Só com o prazo dela vencido a dúvida acaba.
    const over = checked.absence_is_proof && effect.expires_at !== null && effect.expires_at <= effect.updated_at;
    // Só envia quem ainda tem a vez, e com a reserva inteira: a conferência pode ter demorado mais que ela.
    const kept = await tx((q) =>
      q(
        `update autonomy.effects e
            set attempts = attempts + 1, in_doubt = not $2, flight_expires_at = t.now + make_interval(secs => $5),
                expires_at = case when $3 and expires_at is not null then greatest(expires_at, t.now + make_interval(secs => $5)) end
           from (select coalesce($6::timestamptz, clock_timestamp()) as now) t
          where e.id = $1 and flight_token = $4 returning flight_expires_at`,
        [effect.id, over, request.expiry_honored ?? false, token, request.flight_seconds ?? DEFAULT_FLIGHT_SECONDS, request.now ?? null],
      ));
    if (!kept.rows[0]) return settle({ outcome: "unknown", reason: "another attempt took over during the check" }, "query");
    attempt.expires_at = kept.rows[0].flight_expires_at;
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

export interface NamedOperation {
  operation: string;
  slot: string;
  seq: number;
  /**
   * Os OUTROS pedidos deste lugar ainda sem desfecho, do mais novo ao mais velho. Não vazio: enviar agora
   * pode repetir um deles com outras palavras. Só quem pede sabe se é outra intenção ou o mesmo pedido
   * reescrito; na dúvida, resolva o pendente antes (`runEffect` com a `operation` dele).
   */
  unresolved: Pick<Effect, "operation" | "seq" | "body">[];
}

/**
 * O nome da operação quando quem pede não tem identidade própria (uma frase numa conversa). Pedir de
 * novo a mesma coisa enquanto ela está incerta, ou no ar, é a mesma operação, a não ser que outro pedido
 * do mesmo lugar tenha sido aplicado depois dela; qualquer outro pedido é novo. Por isso sexta, segunda
 * e sexta de novo são três operações, mesmo que a primeira tenha ficado sem resposta.
 */
export async function operationFor(q: Query, slot: string, body: unknown): Promise<NamedOperation> {
  requireText("slot", slot);
  const { rows } = await q(
    `select operation, seq, body, body_hash, outcome, not exists (
              select 1 from autonomy.effects l where l.organization_id = e.organization_id and l.slot = e.slot and l.seq > e.seq and l.outcome = 'applied') as current
       from autonomy.effects e where ${OWN} and slot = $1 and (outcome = 'unknown' or seq = (select max(seq) from autonomy.effects where ${OWN} and slot = $1)) order by seq desc`,
    [slot],
  );
  const hash = contentHash(body);
  const unknown = rows.filter((row) => row.outcome === "unknown");
  const same = unknown.find((row) => row.current && row.body_hash === hash);
  const seq: number = same?.seq ?? (rows[0]?.seq ?? 0) + 1;
  return { operation: `${slot}#${seq}`, slot, seq, unresolved: unknown.filter((row) => row !== same).map(({ operation, seq, body }) => ({ operation, seq, body })) };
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

/**
 * Uma pessoa olhou no outro lado e diz o que aconteceu. Não vale com uma chamada no ar. O fato do produto
 * (`on_applied`) entra na próxima `runEffect` desta operação; se não vai haver outra, grave-o aqui, na
 * mesma transação. Se ela disser `not_applied` e a resposta antiga chegar depois, veja `other_keys`.
 */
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
