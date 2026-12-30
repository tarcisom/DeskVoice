import { describe as group, expect, it } from "vitest";
import en from "../../../i18n/en/privacy";
import es from "../../../i18n/es/privacy";
import ptBR from "../../../i18n/pt-BR/privacy";
import { describe, type Entry } from "./privacy-panel";

const confirmed = (provider: string): Entry => ({
  id: "1",
  at: "2026-11-17T11:00:00.000Z",
  kind: "analyst_provider_confirmed",
  actorName: null,
  payload: { analystId: "a-1", analystName: "Jev", decisionModel: "jev", provider, confirmedByName: "Ana" },
});

group("o Registro da privacidade", () => {
  it("o recibo do analista mostra o nome do fornecedor, e nunca o id gravado (R6, fatia 4)", () => {
    for (const [t, locale] of [[ptBR, "pt-BR"], [en, "en"], [es, "es"]] as const) {
      const line = describe(confirmed("typesafe"), t, locale);
      expect(line).toContain("TypeSafe");
      expect(line).not.toContain("typesafe");
      expect(line).toContain("Ana");
    }
    // Fornecedor sem nome conhecido sai como foi gravado: a tela não inventa um nome.
    expect(describe(confirmed("acme"), ptBR, "pt-BR")).toContain("acme");
  });

  it("a leitura pelo servidor MCP aparece com o nome da ferramenta, nos três idiomas", () => {
    const read: Entry = { id: "2", at: "2026-12-11T11:00:00.000Z", kind: "mcp_tool_called", actorName: null, payload: { tokenId: "t-1", tool: "ler_ligacao", callId: "c-1" } };
    for (const [t, locale] of [[ptBR, "pt-BR"], [en, "en"], [es, "es"]] as const) {
      const line = describe(read, t, locale);
      expect(line).toContain("ler_ligacao");
      expect(line).toContain("MCP");
    }
  });

  it("a cota de horas da gravação do atendente: a mudança e o que saiu por ela, nos três idiomas", () => {
    const changed: Entry = { id: "3", at: "2026-12-29T11:00:00.000Z", kind: "attendant_recording_quota_changed", actorName: null, payload: { from: null, to: 60 } };
    const trimmed: Entry = { id: "4", at: "2026-12-29T12:00:00.000Z", kind: "attendant_recordings_purged", actorName: null, payload: { count: 3, quotaHours: 60, seconds: 215_000 } };
    for (const [t, locale] of [[ptBR, "pt-BR"], [en, "en"], [es, "es"]] as const) {
      const line = describe(changed, t, locale);
      expect(line).toContain("60");
      expect(line).toContain(t.noQuota);
      expect(line).toContain(t.integratedService);
      const over = describe(trimmed, t, locale);
      expect(over).toBe(t.attendantRecordingsOverQuota.replace("{hours}", "60").replace("{count}", "3"));
    }
    expect(describe(trimmed, ptBR, "pt-BR")).toContain("limite de 60 horas");
  });
});
