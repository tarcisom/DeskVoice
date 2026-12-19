import { afterEach, describe, expect, it, vi } from "vitest";
import { panelPath } from "../server/base-path";
import { basePath, withBase } from "./base-path";

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("withBase", () => {
  it("sem caminho base não muda nada", () => {
    vi.stubEnv("NEXT_PUBLIC_PANEL_BASE_PATH", "");
    expect(basePath()).toBe("");
    expect(withBase("/api/v1/x")).toBe("/api/v1/x");
    expect(withBase("/login?sso=used")).toBe("/login?sso=used");
  });

  it("sem a variável também não muda nada", () => {
    vi.stubEnv("NEXT_PUBLIC_PANEL_BASE_PATH", undefined);
    expect(basePath()).toBe("");
    expect(withBase("/calls")).toBe("/calls");
  });

  it("com /voz prefixa uma vez só", () => {
    vi.stubEnv("NEXT_PUBLIC_PANEL_BASE_PATH", "/voz");
    expect(basePath()).toBe("/voz");
    expect(withBase("/api/v1/x")).toBe("/voz/api/v1/x");
    expect(withBase("/voz/api/v1/x")).toBe("/voz/api/v1/x");
    expect(withBase("/voz")).toBe("/voz");
    // Um caminho que só começa com as mesmas letras não é o caminho base.
    expect(withBase("/vozes")).toBe("/voz/vozes");
    expect(withBase("calls")).toBe("/voz/calls");
  });

  it("a barra no fim e a barra sozinha não viram parte do prefixo", () => {
    vi.stubEnv("NEXT_PUBLIC_PANEL_BASE_PATH", "/voz/");
    expect(withBase("/calls")).toBe("/voz/calls");
    vi.stubEnv("NEXT_PUBLIC_PANEL_BASE_PATH", "/");
    expect(basePath()).toBe("");
    expect(withBase("/calls")).toBe("/calls");
  });

  it("o servidor prefixa pela mesma fonte que a tela", () => {
    vi.stubEnv("NEXT_PUBLIC_PANEL_BASE_PATH", "");
    expect(panelPath("/login?sso=expired")).toBe("/login?sso=expired");
    vi.stubEnv("NEXT_PUBLIC_PANEL_BASE_PATH", "/voz");
    expect(panelPath("/login?sso=expired")).toBe("/voz/login?sso=expired");
    expect(panelPath("/calls")).toBe("/voz/calls");
  });
});
