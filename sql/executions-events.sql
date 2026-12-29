-- DeskLabs Autonomy 0.1.0. Opcional: o fim de toda execução vira evento, na mesma transação do fim.
-- Rode depois de sql/executions.sql e de sql/events.sql. É o único arquivo que cita dois módulos.
--
-- Um gatilho, e não código no trabalhador, porque nem todo fim passa por ele: reserva vencida, prazo,
-- cancelamento e filho de quem terminou também encerram. O erro não vai no evento: pode conter dado
-- pessoal, e evento não se reescreve. Ele está na execução, que `subject` aponta.
create function autonomy.record_execution_end() returns trigger language plpgsql as $$
begin
  insert into autonomy.events (organization_id, type, subject, data, correlation_id, causation_id, hop, occurred_at)
  values (new.organization_id, 'execution.' || new.state, new.id::text,
          jsonb_build_object('kind', new.kind, 'agent', new.agent, 'agent_version', new.agent_version, 'outcome', new.outcome, 'attempts', new.attempts),
          new.correlation_id, new.id, new.hop, new.finished_at);
  return null;
end
$$;
create trigger executions_record_end after update on autonomy.executions
  for each row when (old.state is distinct from new.state and new.state in ('completed', 'failed', 'canceled', 'rejected')) execute function autonomy.record_execution_end();
