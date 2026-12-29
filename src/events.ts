import { DEFAULT_MAX_HOP, requireHop, requireText, storableJson, type Query } from "./shared.ts";

export interface StoredEvent {
  position: number;
  id: string;
  organization_id: string;
  source: string;
  type: string;
  subject: string | null;
  data: unknown;
  correlation_id: string;
  causation_id: string | null;
  hop: number;
  occurred_at: Date;
  recorded_at: Date;
}

export interface NewEvent {
  type: string;
  /** Do que o fato trata, como id opaco. */
  subject?: string;
  /** Guarde ponteiro, e não conteúdo pessoal: o evento não pode ser reescrito depois. */
  data?: unknown;
  /** Ausente: o evento começa uma cadeia nova. */
  correlation_id?: string;
  /** O id do que causou este fato: evento, chave de uma ação ou execução. */
  causation_id?: string;
  hop?: number;
  max_hop?: number;
  /** De evento recebido de fora: `source` e `id` de quem mandou. O mesmo par só entra uma vez. */
  source?: string;
  id?: string;
  occurred_at?: Date;
}

const toEvent = (row: any): StoredEvent => ({ ...row, position: Number(row.position) });

/** Os campos de causa de um fato que decorre deste, dentro do mesmo produto. */
export const causedBy = (event: Pick<StoredEvent, "id" | "correlation_id" | "hop">) => ({
  correlation_id: event.correlation_id,
  causation_id: event.id,
  hop: event.hop,
});

/**
 * Grava o fato na transação dele: desfez o fato, desfez o evento. `recorded: false` quer dizer que
 * este `source` + `id` já estava gravado, e o que volta é o primeiro.
 */
export async function recordEvent(q: Query, event: NewEvent): Promise<{ event: StoredEvent; recorded: boolean }> {
  requireText("type", event.type);
  const hop = requireHop(event.hop ?? 0, event.max_hop ?? DEFAULT_MAX_HOP);
  const inserted = await q(
    `insert into autonomy.events (id, source, type, subject, data, correlation_id, causation_id, hop, occurred_at)
     values (coalesce($1::uuid, gen_random_uuid()), $2, $3, $4, $5::jsonb, coalesce($6::uuid, gen_random_uuid()), $7, $8, coalesce($9::timestamptz, clock_timestamp()))
     on conflict (organization_id, source, id) do nothing
     returning *`,
    [event.id ?? null, event.source ?? "local", event.type, event.subject ?? null, storableJson(event.data ?? {}), event.correlation_id ?? null, event.causation_id ?? null, hop, event.occurred_at ?? null],
  );
  if (inserted.rows[0]) return { event: toEvent(inserted.rows[0]), recorded: true };
  const existing = await q("select * from autonomy.events where organization_id = autonomy.current_organization() and source = $1 and id = $2", [event.source ?? "local", event.id]);
  return { event: toEvent(existing.rows[0]), recorded: false };
}

/**
 * Lê o registro em ordem, para tela e investigação. Não é fila de entrega: uma transação longa pode
 * confirmar depois com `position` menor. Para reagir a um fato, enfileire o trabalho na transação dele.
 */
export async function readEvents(q: Query, filter: { correlation_id?: string; subject?: string; after?: number; limit?: number } = {}): Promise<StoredEvent[]> {
  const { rows } = await q(
    `select * from autonomy.events
      where organization_id = autonomy.current_organization()
        and ($1::uuid is null or correlation_id = $1)
        and ($2::text is null or subject = $2)
        and position > $3
      order by position limit $4`,
    [filter.correlation_id ?? null, filter.subject ?? null, filter.after ?? 0, filter.limit ?? 100],
  );
  return rows.map(toEvent);
}
