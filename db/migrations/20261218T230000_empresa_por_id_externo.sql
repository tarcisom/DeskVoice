-- O id que o serviço integrado (o Atendimento Único) dá à empresa que pede para criar.
--
-- `POST /api/v1/service/organizations` pode perder a resposta depois de confirmar (o tempo do serviço
-- acaba antes). Com o `externalId`, a nova tentativa devolve a MESMA organização em vez de criar uma
-- segunda (`createServiceOrganization` em `packages/core/src/service-organizations.ts`).
--
-- Coluna em `organizations`, e não uma setting: é um dado da organização visto de fora dela (quem a
-- criou e como ele a chama), escrito só pelo papel de sistema, e a exclusão apaga a linha inteira,
-- então o id volta a ficar livre quando a empresa sai de vez. Uma setting ficaria ao alcance das
-- telas da organização. A unicidade é do banco: dois pedidos simultâneos nunca gravam o mesmo id
-- (a função ainda os enfileira numa trava, para o segundo achar o primeiro em vez de errar).
--
-- Nula nas organizações que já existem e nas criadas sem o id. Postgres não guarda NUL em `text`;
-- o `check` cobre o tamanho (1 a 200).
--
-- Trava: coluna anulável sem padrão (só catálogo) e um índice único sobre uma tabela pequena.
alter table organizations
  add column external_id text check (length(external_id) between 1 and 200);

create unique index organizations_external_id_key on organizations (external_id) where external_id is not null;
