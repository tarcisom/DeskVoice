-- Atendentes humanos do Atendimento Único na voz (Etapas 3 e 4, frente A). A linha pode tocar direto
-- para os atendentes (`phone_numbers.mode = 'attendants'`), a IA pode transferir para eles
-- (`agents.transfer_target = 'attendants'`), e o motor guarda o estado da chamada com atendente e a
-- caixa de saída dos eventos para o AU. Desenho: au-voz-e2/docs/superpowers/specs/2026-12-20-voz-etapas3-4-atendente-e-saida-design.md.
--
-- Trava: os checks de `phone_numbers.mode` nasceram sem nome (20261118T183724); o bloco abaixo os
-- acha pela definição e recria com nome. Nenhuma linha existente muda.
do $$
declare c record;
begin
  for c in
    select conname from pg_constraint
    where conrelid = 'phone_numbers'::regclass and contype = 'c' and pg_get_constraintdef(oid) like '%mode%'
  loop
    execute format('alter table phone_numbers drop constraint %I', c.conname);
  end loop;
end $$;
alter table phone_numbers add constraint phone_numbers_mode_check check (mode in ('ai', 'ivr', 'attendants'));
alter table phone_numbers add constraint phone_numbers_ivr_needs_menu check (mode <> 'ivr' or ivr_menu_id is not null);

alter table agents add column transfer_target text not null default 'e164'
  check (transfer_target in ('e164', 'attendants'));

create table attendant_calls (
  call_id uuid primary key,
  organization_id uuid not null references organizations (id) on delete cascade,
  origin text not null check (origin in ('line', 'ai_transfer', 'attendant_outbound', 'ai_outbound')),
  -- `userId` opaco do AU: quem pediu a saída. Nome e contato não são guardados.
  requested_by text check (requested_by is null or length(requested_by) between 1 and 200),
  claimed_by text check (claimed_by is null or length(claimed_by) between 1 and 200),
  claimed_at timestamptz,
  -- O evento que fechou a chamada para o AU (`missed`, `ended`, `returned_to_ai`, `outbound_result`):
  -- cadeado contra o segundo fim, inclusive no retry da rotina `summarize_call`.
  terminal_type text check (terminal_type is null or terminal_type in ('missed', 'ended', 'returned_to_ai', 'outbound_result')),
  -- O `reason` do evento terminal: o `endedReason` do GET de estado (§5.1), depois que a caixa entregou e apagou.
  ended_reason text,
  next_seq integer not null default 1,
  created_at timestamptz not null,
  foreign key (organization_id, call_id) references calls (organization_id, id) on delete cascade
);

create table attendant_call_events (
  organization_id uuid not null references organizations (id) on delete cascade,
  call_id uuid not null,
  seq integer not null check (seq >= 1),
  type text not null check (type in ('ringing', 'claimed', 'connected', 'returned_to_ai', 'missed', 'ended', 'outbound_result')),
  at timestamptz not null,
  user_id text,
  reason text,
  attempts integer not null default 0,
  next_at timestamptz not null,
  primary key (call_id, seq),
  foreign key (organization_id, call_id) references calls (organization_id, id) on delete cascade
);
create index attendant_call_events_due_idx on attendant_call_events (next_at);

alter table attendant_calls enable row level security;
alter table attendant_calls force row level security;
create policy organization_isolation on attendant_calls
  using (organization_id = nullif(current_setting('app.organization_id', true), '')::uuid)
  with check (organization_id = nullif(current_setting('app.organization_id', true), '')::uuid);
grant select, insert, update, delete on attendant_calls to deskvoice_app, deskvoice_system;

alter table attendant_call_events enable row level security;
alter table attendant_call_events force row level security;
create policy organization_isolation on attendant_call_events
  using (organization_id = nullif(current_setting('app.organization_id', true), '')::uuid)
  with check (organization_id = nullif(current_setting('app.organization_id', true), '')::uuid);
grant select, insert, update, delete on attendant_call_events to deskvoice_app, deskvoice_system;
