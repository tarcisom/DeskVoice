-- O passe de entrada única do serviço integrado (o Atendimento Único).
--
-- O serviço pede um passe para uma pessoa (e-mail, nome e papel) numa organização que ele criou; o
-- navegador da pessoa traz o passe ao painel, que o consome uma vez só e abre a sessão do vínculo
-- dela ali. O passe vale 60 segundos (`SSO_TICKET_SECONDS` em `packages/core/src/sso-tickets.ts`) e
-- queima no primeiro uso, mesmo vencido ou recusado.
--
-- O banco guarda só o hash do passe (`hashToken`, como o token de sessão): o passe em claro nasce uma
-- vez e vai direto para o serviço.
--
-- Só o papel de sistema escreve aqui. A organização só lê as próprias linhas, presa à organização
-- pela RLS (a mesma forma de `organization_limits`): nenhuma rota de organização emite nem consome.
-- Só acrescenta: quem já instalou não vê mudança até o serviço emitir um passe.
create table sso_tickets (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references organizations (id) on delete cascade,
  token_hash text not null unique,
  email citext not null check (length(btrim(email::text)) > 0),
  name text not null check (length(btrim(name)) > 0),
  role text not null check (role in ('admin', 'operator')),
  expires_at timestamptz not null,
  consumed_at timestamptz,
  created_at timestamptz not null default now()
);
create index sso_tickets_org_idx on sso_tickets (organization_id, created_at desc);

alter table sso_tickets enable row level security;
alter table sso_tickets force row level security;
create policy organization_isolation on sso_tickets
  using (organization_id = nullif(current_setting('app.organization_id', true), '')::uuid)
  with check (organization_id = nullif(current_setting('app.organization_id', true), '')::uuid);
-- O `select` da organização é a forma "escrita pelo sistema" do teste de isolamento gerado
-- (`packages/core/test/isolation.db.test.ts`); a RLS acima a prende às próprias linhas, e o que ela
-- vê do passe é só o hash.
grant select on sso_tickets to deskvoice_app;
grant select, insert, update, delete on sso_tickets to deskvoice_system;
