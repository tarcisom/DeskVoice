-- Ligação pelo WhatsApp com a sessão de outro sistema da mesma instalação (o Atendimento Único): a
-- organização adota, pelo nome, uma sessão do WaCalls que ela não criou, e o motor passa a atender
-- as ligações dela. A sessão continua do outro sistema: o motor nunca a despareia nem a apaga.
-- Desenho: docs/plans/2026-12-20-whatsapp-adotado.md.
--
-- Trava: só cria uma tabela nova (vazia); nada muda nas que já existem.
create table whatsapp_call_adoptions (
  organization_id uuid primary key references organizations (id) on delete cascade,
  -- Nome da sessão no WaCalls. Nunca `deskvoice_*`, em qualquer caixa: essas são as próprias desta instalação.
  session_name text not null unique
    check (session_name ~ '^[A-Za-z0-9_-]{1,100}$' and session_name not ilike 'deskvoice\_%'),
  adopted_at timestamptz not null
);

alter table whatsapp_call_adoptions enable row level security;
alter table whatsapp_call_adoptions force row level security;
create policy organization_isolation on whatsapp_call_adoptions
  using (organization_id = nullif(current_setting('app.organization_id', true), '')::uuid)
  with check (organization_id = nullif(current_setting('app.organization_id', true), '')::uuid);
grant select, insert, update, delete on whatsapp_call_adoptions to deskvoice_app, deskvoice_system;
