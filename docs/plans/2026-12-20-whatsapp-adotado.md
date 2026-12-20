# Ligação pelo WhatsApp com a sessão adotada de outro sistema (plano da Frente A)

> Cópia da Frente A do plano da Etapa 2 do pacote Voz, escrito no repositório do Atendimento Único
> (`docs/superpowers/plans/2026-12-20-voz-etapa2-plano.md`, branch `feat/voz-etapa2`). Os **Contratos** abaixo são os
> mesmos das quatro frentes; mudança aqui é mudança lá. Regras do repositório: `AGENTS.md`.

**Objetivo:** o serviço integrado (Atendimento Único, mesma instalação) pede que uma organização adote, pelo nome, uma
sessão do WaCalls que ele já pareou; o motor passa a atender as ligações dessa sessão com o agente escolhido no bloco
"Ligação pelo WhatsApp" e nunca desconecta o aparelho. Suspender ou excluir a organização pelo serviço solta a sessão.

**Regras que valem aqui:** migration publicada nunca é editada (nome `<AAAAMMDDTHHMMSS>_<slug>.sql` com a hora real UTC);
SQL só em `packages/core`; `withSystem` fora do core só com entrada na allowlist; env nova em `fences/env-allowlist.ts`
com padrão; texto de tela nos dicionários (pt-BR, en, es); rota de escrita classificada em
`fences/support-session-routes.ts`; `.changes/<slug>.md` por mudança; `LICENSE` (MIT) intocada; testes nunca chamam o
WaCalls real (`apps/voice/src/testing/fake-wacalls.ts`). Commits com `git add <caminhos>` explícitos, sem
`git stash`, sem force push.

## Contratos

Copiar **literalmente** em cada frente. Mudança aqui é mudança nas quatro.

### C1. Central — rota de serviço da adoção (Frente A produz; Frente B consome)

Base: `${VOZ_SERVICO_URL:-http://voz-painel:3000/voz}/api/v1/service`. Autenticação: `Authorization: Bearer
<VOZ_SERVICO_TOKEN>` (o `SERVICE_TOKEN` do painel). `{id}` = `central_org_id` (UUID). Envelope de sucesso
`{ "ok": true, "data": {...} }`; de erro `{ "ok": false, "error": { "code": "...", "message": "..." } }`.

**`GET /organizations/{id}/whatsapp-adoption`**
- 200 `{ "adopted": true, "sessionName": "org_1b2c…", "adoptedAt": "2026-12-20T12:00:00.000Z", "agentReady": true, "agentName": "Recepção" }`
- 200 `{ "adopted": false, "sessionName": null, "adoptedAt": null, "agentReady": false, "agentName": null }`
- 404 `organization_unavailable` (não existe, fundadora). Empresa suspensa ou em exclusão **responde 200** (para o AU
  conferir que soltou).

**`PUT /organizations/{id}/whatsapp-adoption`** corpo `z.strictObject({ sessionName: z.string() })`
- `sessionName` válido: `^[A-Za-z0-9_-]{1,100}$` e **não** começa com `deskvoice_`.
- 200 `{ "status": "adopted", "sessionName": "org_…", "agentReady": true }` — idempotente; a mesma empresa com outro
  nome troca o nome.
- 400 `invalid_session_name` · 400 `validation_error` (corpo fora da forma)
- 404 `organization_unavailable` (não existe, suspensa, em exclusão, fundadora)
- 409 `whatsapp_agent_not_ready` (sem agente escolhido em `whatsapp_call_sessions.agent_id`, ou agente `enabled = false`)
- 409 `session_adopted_elsewhere` (o nome já é de outra empresa)
- 409 `own_whatsapp_session_exists` (a empresa tem sessão própria: `whatsapp_call_sessions.wacalls_session_id` não nulo)

**`DELETE /organizations/{id}/whatsapp-adoption`** sem corpo
- 200 `{ "status": "released" }` ou `{ "status": "not_adopted" }` — vale para empresa ativa, suspensa ou em exclusão.
- 404 `organization_unavailable` (não existe, fundadora). O AU trata 404 como "solto".

Comuns: 401 `unauthenticated`, 503 `service_token_missing`.

### C2. Central — o que o motor atende (Frente A)

- Sessão própria: nome `deskvoice_<uuid>` (como hoje).
- Sessão adotada: `whatsapp_call_adoptions.session_name = <nome>` de empresa **ativa** (`suspended_at is null` e
  `deleting_at is null`).
- Qualquer outra sessão: ignorada, sem pedido ao WaCalls, log `info` `"WhatsApp call on a session that is not ours"`.
- Adotada nunca recebe a fala de "indisponível", nunca é despareada nem apagada pela central.
- Dono no WaCalls ao atender: `X-Client-Id: deskvoice-call-<id da chamada>` (como hoje). O AU **não** depende deste
  prefixo.

### C3. Central — variáveis de ambiente do motor (Frente A produz; Frente D consome)

| Variável | Padrão | Regra |
|----------|--------|-------|
| `WACALLS_URL` | `http://wacalls:8080` | `http:` ou `https:`, sem usuário/senha, caminho `/` ou vazio, sem `?`/`#`. Inválida: log `error` e o motor se comporta como "não configurado" (não derruba o processo). |
| `WACALLS_API_TOKEN` | vazio | Já existe. Vazio = a ligação pelo WhatsApp não existe no motor. |


## Frente A — fork do DeskVoice (`DeskVoice-e2`, branch `feat/whatsapp-adotado`)

Cópia desta seção em `DeskVoice-e2/docs/plans/2026-12-20-whatsapp-adotado.md`.

**Produz:** C1, C2, C3. **Consome:** nada do AU (o WaCalls é simulado pelo `apps/voice/src/testing/fake-wacalls.ts`).

**Gate de cada tarefa:** `pnpm lint && pnpm typecheck && pnpm fences && pnpm test`; tarefas com SQL ou banco, também
`pnpm test:db` (Docker). No Windows sem Docker: rodar `pnpm test:db` no WSL ou deixar para o CI e dizer isso.

**Leitura obrigatória antes de começar:** `AGENTS.md`; `docs/specs/2026-11-12-ligacao-pelo-whatsapp.md` §2–3;
`apps/voice/src/whatsapp-calls.ts`; `apps/voice/src/wacalls-client.ts`; `apps/voice/src/whatsapp-calls-deletion.ts`;
`packages/core/src/service-organizations.ts`; `apps/panel/src/server/service-auth.ts`;
`apps/panel/src/server/whatsapp-calls.ts`; `apps/voice/src/testing/fake-wacalls.ts`.

### Task A1: Tabela de adoção

**Files:**
- Create: `db/migrations/<AAAAMMDDTHHMMSS>_whatsapp_adotado.sql` (carimbo = `date -u +%Y%m%dT%H%M%S` na hora de criar)
- Modify: `packages/core/test/org-rows.ts` (a tabela nova entra no inventário de linhas por empresa, se o arquivo
  listar tabelas)
- Test: `packages/core/src/migrate.db.test.ts` (se ele enumera tabelas), a cerca `every-table-has-organization-id`

```sql
-- Ligação pelo WhatsApp com a sessão de outro sistema da mesma instalação (o Atendimento Único): a
-- organização adota, pelo nome, uma sessão do WaCalls que ela não criou, e o motor passa a atender
-- as ligações dela. A sessão continua do outro sistema: o motor nunca a despareia nem a apaga.
-- Desenho: docs/plans/2026-12-20-whatsapp-adotado.md.
create table whatsapp_call_adoptions (
  organization_id uuid primary key references organizations (id) on delete cascade,
  -- Nome da sessão no WaCalls. Nunca `deskvoice_*`: essas são as próprias desta instalação.
  session_name text not null unique
    check (session_name ~ '^[A-Za-z0-9_-]{1,100}$' and session_name not like 'deskvoice\_%'),
  adopted_at timestamptz not null
);

alter table whatsapp_call_adoptions enable row level security;
alter table whatsapp_call_adoptions force row level security;
create policy organization_isolation on whatsapp_call_adoptions
  using (organization_id = nullif(current_setting('app.organization_id', true), '')::uuid)
  with check (organization_id = nullif(current_setting('app.organization_id', true), '')::uuid);
grant select, insert, update, delete on whatsapp_call_adoptions to deskvoice_app, deskvoice_system;
```

- [ ] **Step 1:** Criar o arquivo com o carimbo real. Conferir que o nome é posterior à última migration
  (`ls db/migrations | tail -1`) e à última release (cerca `migrations-come-after-the-last-release`).
- [ ] **Step 2:** `pnpm fences` → PASS (`migrations-are-timestamped-and-unique`, `every-table-has-organization-id`).
  `pnpm test:db packages/core/src/migrate.db.test.ts` → PASS (instalação do zero e atualização).
- [ ] **Step 3:** Commit `feat(whatsapp): tabela de adoção de sessão do WaCalls`.

### Task A2: Adoção no núcleo

**Files:**
- Create: `packages/core/src/whatsapp-adoption.ts`
- Test: `packages/core/src/whatsapp-adoption.db.test.ts` (molde: `packages/core/src/service-organizations.db.test.ts`,
  mesmos helpers de banco e limpeza das empresas criadas)
- Modify: `packages/core/src/index.ts` (`export * from "./whatsapp-adoption";`)

**Interfaces (produz):**

```ts
export const ADOPTABLE_SESSION_NAME = /^[A-Za-z0-9_-]{1,100}$/;
export interface WhatsAppAdoption {
  adopted: boolean;
  sessionName: string | null;
  adoptedAt: Date | null;
  agentReady: boolean;
  agentName: string | null;
}
/** Lança Error("invalid_session_name" | "organization_unavailable" | "whatsapp_agent_not_ready" | "session_adopted_elsewhere" | "own_whatsapp_session_exists"). */
export function adoptWhatsAppSession(db: Db, organizationId: string, sessionName: string, now: Date): Promise<{ status: "adopted"; sessionName: string; agentReady: true }>;
export function releaseWhatsAppSession(db: Db, organizationId: string): Promise<"released" | "not_adopted" | "not_found">;
export function readWhatsAppAdoption(db: Db, organizationId: string): Promise<WhatsAppAdoption | null>; // null = empresa não existe
/** Para o motor: a empresa ATIVA que adotou a sessão com este nome, ou null. Atravessa empresas (withSystem). */
export function organizationOfAdoptedSession(db: Db, sessionName: string): Promise<string | null>;
```

Regras: `adopt` roda em `withSystem` com `select ... from organizations where id = $1 for update` (inexistente,
suspensa, em exclusão ou fundadora → `organization_unavailable`, a mesma régua de `service-organizations.ts`); depois,
em `withOrg`, confere agente (`whatsapp_call_sessions.agent_id` + `agents.enabled`) e sessão própria
(`wacalls_session_id is not null`); grava com `insert ... on conflict (organization_id) do update set session_name =
excluded.session_name` e traduz o `23505` da unicidade de `session_name` em `session_adopted_elsewhere`.
`release` vale para empresa suspensa e em exclusão. `organizationOfAdoptedSession` junta `organizations` e filtra
`suspended_at is null and deleting_at is null`.

- [ ] **Step 1: Teste que falha** (`whatsapp-adoption.db.test.ts`):

```ts
describe("adoção de sessão do WaCalls", () => {
  it("sem agente escolhido, recusa", async () => {
    const org = await novaEmpresa(db);
    await expect(adoptWhatsAppSession(db, org, "org_aaaa", now)).rejects.toThrow("whatsapp_agent_not_ready");
  });
  it("com agente desligado, recusa", async () => {
    const org = await novaEmpresa(db);
    await escolherAgente(db, org, { enabled: false });
    await expect(adoptWhatsAppSession(db, org, "org_aaaa", now)).rejects.toThrow("whatsapp_agent_not_ready");
  });
  it("adota, é idempotente e troca o nome", async () => {
    const org = await novaEmpresa(db);
    await escolherAgente(db, org, { enabled: true });
    expect(await adoptWhatsAppSession(db, org, "org_aaaa", now)).toEqual({ status: "adopted", sessionName: "org_aaaa", agentReady: true });
    expect(await adoptWhatsAppSession(db, org, "org_aaaa", now)).toMatchObject({ status: "adopted" });
    await adoptWhatsAppSession(db, org, "org_bbbb", now);
    expect((await readWhatsAppAdoption(db, org))?.sessionName).toBe("org_bbbb");
  });
  it("o mesmo nome não serve a duas empresas", async () => {
    const a = await empresaComAgente(db); const b = await empresaComAgente(db);
    await adoptWhatsAppSession(db, a, "org_cccc", now);
    await expect(adoptWhatsAppSession(db, b, "org_cccc", now)).rejects.toThrow("session_adopted_elsewhere");
  });
  it("nome próprio da instalação ou fora da forma é recusado", async () => {
    const org = await empresaComAgente(db);
    for (const nome of ["deskvoice_00000000-0000-4000-8000-000000000000", "", "a b", "x".repeat(101)])
      await expect(adoptWhatsAppSession(db, org, nome, now)).rejects.toThrow("invalid_session_name");
  });
  it("empresa com sessão própria não adota", async () => {
    const org = await empresaComAgente(db);
    await sessaoPropria(db, org, "wc-1");
    await expect(adoptWhatsAppSession(db, org, "org_dddd", now)).rejects.toThrow("own_whatsapp_session_exists");
  });
  it("suspensa: não adota, mas solta; e o motor não a acha", async () => {
    const org = await empresaComAgente(db);
    await adoptWhatsAppSession(db, org, "org_eeee", now);
    await suspendServiceOrganization(db, org, now);           // Task A3 apaga a adoção aqui
    expect(await organizationOfAdoptedSession(db, "org_eeee")).toBeNull();
    expect(await releaseWhatsAppSession(db, org)).toBe("not_adopted");
    await expect(adoptWhatsAppSession(db, org, "org_eeee", now)).rejects.toThrow("organization_unavailable");
  });
  it("o motor acha a empresa ativa pelo nome e nada mais", async () => {
    const org = await empresaComAgente(db);
    await adoptWhatsAppSession(db, org, "org_ffff", now);
    expect(await organizationOfAdoptedSession(db, "org_ffff")).toBe(org);
    expect(await organizationOfAdoptedSession(db, "org_zzzz")).toBeNull();
  });
  it("isolamento: uma empresa não lê a adoção da outra por withOrg", async () => {
    const a = await empresaComAgente(db); const b = await empresaComAgente(db);
    await adoptWhatsAppSession(db, a, "org_gggg", now);
    const visto = await withOrg(db, b, (q) => q.many("select session_name from whatsapp_call_adoptions"));
    expect(visto).toEqual([]);
  });
  it("empresa inexistente: read null, release not_found", async () => {
    const id = "00000000-0000-4000-8000-000000000000";
    expect(await readWhatsAppAdoption(db, id)).toBeNull();
    expect(await releaseWhatsAppSession(db, id)).toBe("not_found");
  });
});
```

(`novaEmpresa`, `escolherAgente`, `empresaComAgente`, `sessaoPropria` são helpers locais do teste: criar empresa como
`service-organizations.db.test.ts` faz, inserir agente e a linha de `whatsapp_call_sessions` com `agent_id`.)

- [ ] **Step 2:** `pnpm test:db packages/core/src/whatsapp-adoption.db.test.ts` → FAIL.
- [ ] **Step 3:** Implementar. Todo SQL neste arquivo (cerca `no-raw-sql-outside-core`).
- [ ] **Step 4:** PASS + `pnpm fences`. Commit `feat(core): adotar e soltar sessão do WaCalls de outro sistema`.

### Task A3: Suspender e excluir pelo serviço soltam a sessão

**Files:**
- Modify: `packages/core/src/service-organizations.ts` (`suspendServiceOrganization` e
  `requestServiceOrganizationDeletion` apagam a linha de `whatsapp_call_adoptions` na mesma transação)
- Test: `packages/core/src/service-organizations.db.test.ts`

- [ ] **Step 1: Teste que falha:** empresa com adoção → `suspendServiceOrganization` → `readWhatsAppAdoption(...).adopted`
  é `false`; o mesmo para `requestServiceOrganizationDeletion` a partir de suspensa com adoção regravada por SQL.
- [ ] **Step 2:** FAIL. **Step 3:** `delete from whatsapp_call_adoptions where organization_id = $1` dentro das duas
  transações (mesma conexão `withSystem`). **Step 4:** PASS. Commit
  `feat(core): suspender ou excluir pelo serviço solta a sessão adotada`.

### Task A4: Rota de serviço

**Files:**
- Create: `apps/panel/src/app/api/v1/service/organizations/[id]/whatsapp-adoption/route.ts`
- Modify: `apps/panel/src/server/service-auth.ts` (`KNOWN_ERRORS` ganha `invalid_session_name: [400, ...]`,
  `whatsapp_agent_not_ready: [409, ...]`, `session_adopted_elsewhere: [409, ...]`, `own_whatsapp_session_exists: [409, ...]`)
- Modify: `fences/support-session-routes.ts` (duas linhas `forbid("service/organizations/[id]/whatsapp-adoption", "PUT"|"DELETE", "rota de serviço do Atendimento Único, sem sessão: adota/solta a sessão do WaCalls")`)
- Test: `apps/panel/src/app/api/v1/service/whatsapp-adoption.db.test.ts` (molde: o teste de rota de serviço que já
  existe para `organizations`/`suspension`; procurar com `git grep -l "service/organizations" -- 'apps/panel/**/*.test.ts'`)

```ts
import { adoptWhatsAppSession, readWhatsAppAdoption, releaseWhatsAppSession } from "@deskvoice/core";
import { z } from "zod";
import { notFound } from "../../../../../../../server/context";
import { handleService } from "../../../../../../../server/service-auth";

export const GET = handleService({ support: false }, async ({ deps, id }) => {
  const adoption = await readWhatsAppAdoption(deps.db, id);
  if (!adoption) throw notFound();
  return { ...adoption, adoptedAt: adoption.adoptedAt?.toISOString() ?? null };
});

const adoption = z.strictObject({ sessionName: z.string().max(200) });
export const PUT = handleService({ support: false, body: adoption }, ({ body, deps, id }) =>
  adoptWhatsAppSession(deps.db, id, body.sessionName, deps.clock.now()),
);

export const DELETE = handleService({ support: false }, async ({ deps, id }) => {
  const status = await releaseWhatsAppSession(deps.db, id);
  if (status === "not_found") throw notFound();
  return { status };
});
```

`notFound()` precisa produzir o código `organization_unavailable` como as rotas vizinhas (conferir o que
`notFound()` devolve hoje e usar o mesmo caminho das rotas de `suspension`).

- [ ] **Step 1: Teste que falha**: sem token → 401; token certo, empresa com agente → PUT 200
  `{ ok: true, data: { status: "adopted", sessionName: "org_x", agentReady: true } }`; GET 200 `adopted: true`; PUT
  sem agente → 409 `whatsapp_agent_not_ready`; PUT `deskvoice_…` → 400 `invalid_session_name`; PUT corpo com campo a
  mais → 400; DELETE → `released`, de novo → `not_adopted`; id inexistente → 404 nas três; id não-UUID → 404 sem tocar
  o banco; cookie de sessão de suporte → recusado.
- [ ] **Step 2:** FAIL. **Step 3:** Implementar. **Step 4:** `pnpm fences` (`support-session-routes-are-classified`) e o
  teste → PASS. Commit `feat(panel): rota de serviço para adotar a sessão do WhatsApp`.

### Task A5: O motor atende sessão adotada

**Files:**
- Modify: `apps/voice/src/whatsapp-calls.ts` (`take()` e o log de sessão desconhecida)
- Modify: `apps/voice/src/wacalls-client.ts` (`wacallsFromEnv` lê `WACALLS_URL`)
- Modify: `fences/env-allowlist.ts` (`WACALLS_URL` com padrão `http://wacalls:8080`)
- Test: `apps/voice/src/whatsapp-calls.db.test.ts` (casos novos), `apps/voice/src/whatsapp-calls.test.ts` (unidade do env)

Mudança em `take()`:

```ts
const own = organizationOfSession(session?.name);
const adopted = own ? null : session?.name ? await organizationOfAdoptedSession(db, session.name) : null;
const organizationId = own ?? adopted;
if (!organizationId || !to) {
  log("info", "WhatsApp call on a session that is not ours; not answering", { wacallsSession: event.sessionId });
  return false;
}
// Só a sessão própria tem o caminho da empresa apagada (fala de indisponível e despareio). A adotada
// nunca é despareada aqui: o aparelho é do outro sistema.
if (own && session && (await organizationGone(db, organizationId))) return answerDeleted(event, entry, organizationId, session);
```

E no ramo `outcome.unavailable` (suspensa ou teto de gasto): se `adopted`, **não** chama `answer`/`playUnavailable`;
loga `info` `"adopted WhatsApp call refused; left ringing"` e devolve `false` (a linha `refused` e o aviso de teto já
foram gravados). Suspensa não chega aqui para adotada (a busca filtra), mas a guarda cobre a corrida.

`wacallsFromEnv`:

```ts
export function wacallsUrlFromEnv(raw: string | undefined, log: Logger = silentLogger): string | null {
  const value = (raw ?? "").trim();
  if (value === "") return WACALLS_URL;
  try {
    const url = new URL(value);
    const clean = (url.protocol === "http:" || url.protocol === "https:") && !url.username && !url.password
      && (url.pathname === "/" || url.pathname === "") && !url.search && !url.hash;
    if (clean) return url.origin;
  } catch { /* cai no log abaixo */ }
  log("error", "WACALLS_URL is not a plain http(s) origin; WhatsApp calls are off", {});
  return null;
}
export const wacallsFromEnv = (log?: Logger): WacallsOptions => {
  const baseUrl = wacallsUrlFromEnv(process.env.WACALLS_URL, log);
  return baseUrl ? { token: process.env.WACALLS_API_TOKEN ?? "", baseUrl } : { token: "" };
};
```

(Token vazio = "não configurado", o caminho que já existe. O comentário do cabeçalho do arquivo passa a dizer que o
endereço é fixo **por padrão** e que `WACALLS_URL` só aceita origem limpa, para o token não ir a caminho com
credencial ou redirecionamento.)

- [ ] **Step 1: Testes que falham** (`whatsapp-calls.db.test.ts`, com `startFakeWacalls()` e o par WebRTC de loopback,
  como os casos vizinhos):
  1. Sessão `org_<uuid>` adotada por empresa com agente ligado: `incoming` → o fake recebe `POST .../webrtc` e
     `POST .../accept` com `X-Client-Id` começando com `deskvoice-call-`; nasce `calls` com `channel = 'whatsapp'`.
  2. Sessão `org_<uuid>` **não** adotada: nenhum pedido a `/calls/...` no fake (`requests` só com `GET /api/sessions`);
     nenhuma linha em `calls`.
  3. Adotada de empresa suspensa: nenhum pedido a `/calls/...`; nenhuma linha.
  4. Adotada com teto de gasto atingido: linha `refused` com `spend_cap_reached`, **nenhum** `accept` (sem fala de
     indisponível).
  5. Adotada sem agente (agente apagado depois): linha `refused` `no_agent` + aviso no painel; nenhum `accept`.
  6. Empresa com adoção excluída (lápide): `unpairDeletingOrganizations` não pede `logout` nem `DELETE /api/sessions/...`
     da sessão adotada.
  7. Sessão própria `deskvoice_<uuid>` continua como antes (um caso existente basta, rodar a suíte inteira).
- [ ] **Step 2: Unidade** (`whatsapp-calls.test.ts` ou `wacalls-client.test.ts` novo):
  `wacallsUrlFromEnv(undefined) === "http://wacalls:8080"`; `"http://wacalls:8080/"` → `"http://wacalls:8080"`;
  `"http://u:p@wacalls:8080"`, `"http://wacalls:8080/x"`, `"http://wacalls:8080?a=1"`, `"ftp://x"`, `"lixo"` → `null`.
- [ ] **Step 3:** FAIL. **Step 4:** Implementar. **Step 5:** `pnpm test` + `pnpm test:db apps/voice/src/whatsapp-calls.db.test.ts apps/voice/src/whatsapp-calls-deletion.db.test.ts` + `pnpm fences` → PASS.
  Commit `feat(voice): atende a ligação da sessão adotada do WhatsApp`.

### Task A6: Painel mostra a adoção e não conecta por cima

**Files:**
- Modify: `apps/panel/src/server/whatsapp-calls.ts` (`WhatsAppCallsView` ganha `adoptedSessionName: string | null`;
  `observeCalls` lê com `readWhatsAppAdoption`; `connectCalls` lança `ApiError(409, "whatsapp_calls_adopted", ...)`
  quando há adoção)
- Modify: `apps/panel/src/app/(app)/settings/whatsapp-calls-panel.tsx` (com adoção: esconde conectar/QR, mostra o
  texto abaixo e mantém a escolha do agente)
- Modify: `apps/panel/src/i18n/pt-BR/whatsapp-calls.ts`, `apps/panel/src/i18n/en/whatsapp-calls.ts`,
  `apps/panel/src/i18n/es/whatsapp-calls.ts`
- Test: `apps/panel/src/app/api/v1/whatsapp-calls.db.test.ts`

Texto (pt-BR): "O número é conectado pelo sistema integrado. Aqui você escolhe o agente que atende as ligações dele." —
sem nome de produto (o fork serve a qualquer integrador).

- [ ] **Step 1: Teste que falha:** empresa com adoção → `GET /api/v1/whatsapp-calls` traz `adoptedSessionName`;
  `POST /api/v1/whatsapp-calls/connect` → 409 `whatsapp_calls_adopted` e o fake não recebe `POST /api/sessions`;
  `PATCH` do agente continua funcionando.
- [ ] **Step 2:** FAIL. **Step 3:** Implementar (dicionário nas três línguas, cerca `ui-text-lives-in-dictionaries`).
- [ ] **Step 4:** PASS. Commit `feat(panel): bloco do WhatsApp mostra o número do sistema integrado`.

### Task A7: Fragmento, verificação e versão

**Files:**
- Create: `.changes/whatsapp-adotado.md`
- Create: `docs/plans/2026-12-20-whatsapp-adotado.md` (esta seção — já entregue pelo planejador)

```markdown
impact: new_capability
section: added
title: Atender a ligação do WhatsApp de um número conectado por outro sistema
O serviço integrado (o Atendimento Único) pode pedir que uma organização adote, pelo nome, uma sessão do WaCalls que ele já conectou na mesma instalação: `PUT /api/v1/service/organizations/{id}/whatsapp-adoption`. O motor passa a atender as ligações dessa sessão com o agente escolhido no bloco Ligação pelo WhatsApp, e nunca a desconecta. Suspender ou excluir a organização pelo serviço solta a sessão. `WACALLS_URL` (opcional, padrão `http://wacalls:8080`) aponta o motor para o WaCalls. Crédito: @tarcisom.
```

- [ ] **Step 1:** `pnpm verify` e `pnpm test:db` completos → PASS (bateria inteira, ~4.000 casos).
- [ ] **Step 2:** Abrir PR `feat/whatsapp-adotado` → `main` do fork. Depois do merge (pelo dono/coordenador), a tag
  `v0.67.0-au.2` e a publicação das imagens seguem o mesmo workflow da `v0.67.0-au.1` (painel construído com
  `PANEL_BASE_PATH=/voz` e `PANEL_FRAME_ANCESTORS=self`). Anotar os três digests (painel, motor, rotinas) no PR.

**Done (Frente A):** C1–C3 cumpridos e testados; `pnpm verify` e `pnpm test:db` verdes; tag `v0.67.0-au.2` publicada
com digests anotados; `LICENSE` sem mudança.


