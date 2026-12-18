import type { NextConfig } from "next";
import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * A configuração do Next é lida uma vez, no carregamento: cada modo importa uma cópia nova com as
 * variáveis do modo. Sem nenhuma das duas, o painel fica exatamente como o original: na raiz e sem
 * aceitar ser embutido.
 */
async function load(env: Record<string, string | undefined>): Promise<NextConfig> {
  vi.resetModules();
  for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
  return (await import("../next.config")).default;
}

async function headersOf(config: NextConfig): Promise<Map<string, string>> {
  const groups = (await config.headers?.()) ?? [];
  const all = groups.find((group) => group.source === "/:path*");
  return new Map((all?.headers ?? []).map((h) => [h.key.toLowerCase(), h.value]));
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

describe("next.config: caminho base e embutir pelo mesmo site", () => {
  it("sem PANEL_BASE_PATH e sem PANEL_FRAME_ANCESTORS: na raiz, sem atalhos novos e proibido embutir", async () => {
    const config = await load({ PANEL_BASE_PATH: undefined, PANEL_FRAME_ANCESTORS: undefined });
    expect(config.basePath).toBeUndefined();
    expect(config.env).toEqual({ NEXT_PUBLIC_PANEL_BASE_PATH: "" });
    expect(config.rewrites).toBeUndefined();
    const headers = await headersOf(config);
    expect(headers.get("x-frame-options")).toBe("DENY");
    expect(headers.get("content-security-policy")).toBe("frame-ancestors 'none'; base-uri 'self'; form-action 'self'");
  });

  it("valor vazio vale o mesmo que ausente", async () => {
    const config = await load({ PANEL_BASE_PATH: "", PANEL_FRAME_ANCESTORS: "" });
    expect(config.basePath).toBeUndefined();
    expect((await headersOf(config)).get("x-frame-options")).toBe("DENY");
  });

  it("qualquer valor que não seja `self` continua proibindo embutir", async () => {
    const config = await load({ PANEL_FRAME_ANCESTORS: "https://outro.exemplo" });
    const headers = await headersOf(config);
    expect(headers.get("x-frame-options")).toBe("DENY");
    expect(headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
  });

  it("com PANEL_BASE_PATH=/voz e PANEL_FRAME_ANCESTORS=self: sob /voz e embutível só pelo mesmo site", async () => {
    const config = await load({ PANEL_BASE_PATH: "/voz", PANEL_FRAME_ANCESTORS: "self" });
    expect(config.basePath).toBe("/voz");
    // A tela e as rotas leem o mesmo prefixo, gravado na construção.
    expect(config.env).toEqual({ NEXT_PUBLIC_PANEL_BASE_PATH: "/voz" });
    const headers = await headersOf(config);
    expect(headers.get("x-frame-options")).toBe("SAMEORIGIN");
    const csp = headers.get("content-security-policy") ?? "";
    expect(csp).toBe("frame-ancestors 'self'; base-uri 'self'; form-action 'self'");
    // O resto dos cabeçalhos não muda com o modo.
    expect(headers.get("x-content-type-options")).toBe("nosniff");
    expect(headers.get("permissions-policy")).toContain("microphone=(self)");
  });

  it("sob caminho base, o atalho /mcp mora no próprio painel (o Caddy do DeskVoice não está na frente)", async () => {
    const config = await load({ PANEL_BASE_PATH: "/voz" });
    const rewrites = await config.rewrites?.();
    expect(rewrites).toEqual([{ source: "/mcp", destination: "/api/mcp" }]);
  });

  it("a barra no fim do caminho base sai", async () => {
    const config = await load({ PANEL_BASE_PATH: "/voz/" });
    expect(config.basePath).toBe("/voz");
    expect(config.env).toEqual({ NEXT_PUBLIC_PANEL_BASE_PATH: "/voz" });
  });
});
