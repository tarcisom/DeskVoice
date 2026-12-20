import { afterEach, describe, expect, it } from "vitest";
import type { Logger } from "./log";
import { WACALLS_URL, organizationOfSession, wacallsFromEnv, wacallsSessionName, wacallsUrlFromEnv } from "./wacalls-client";

// `WACALLS_URL` (contrato C3 de docs/plans/2026-12-20-whatsapp-adotado.md): só uma origem http(s)
// limpa, para o token nunca ir a um caminho com credencial ou redirecionamento.
const logged: Array<[string, string]> = [];
const log: Logger = (level, message) => void logged.push([level, message]);
afterEach(() => {
  logged.length = 0;
});

describe("WACALLS_URL", () => {
  it("sem valor, vale o endereço da rede do Compose", () => {
    expect(wacallsUrlFromEnv(undefined, log)).toBe("http://wacalls:8080");
    expect(wacallsUrlFromEnv("", log)).toBe(WACALLS_URL);
    expect(wacallsUrlFromEnv("   ", log)).toBe(WACALLS_URL);
    expect(logged).toEqual([]);
  });

  it("aceita uma origem http(s), com ou sem a barra final", () => {
    expect(wacallsUrlFromEnv("http://wacalls:8080/", log)).toBe("http://wacalls:8080");
    expect(wacallsUrlFromEnv("http://au-wacalls:8080", log)).toBe("http://au-wacalls:8080");
    expect(wacallsUrlFromEnv("https://wacalls.example.test", log)).toBe("https://wacalls.example.test");
    expect(logged).toEqual([]);
  });

  it("recusa credencial, caminho, consulta, fragmento, outro protocolo e lixo, com um erro no registro", () => {
    for (const raw of ["http://u:p@wacalls:8080", "http://u@wacalls:8080", "http://wacalls:8080/x", "http://wacalls:8080?a=1", "http://wacalls:8080/#x", "ftp://x", "lixo"]) {
      expect(wacallsUrlFromEnv(raw, log), raw).toBeNull();
    }
    expect(logged).toHaveLength(7);
    expect(logged.every(([level, message]) => level === "error" && message === "WACALLS_URL is not a plain http(s) origin; WhatsApp calls are off")).toBe(true);
  });
});

describe("wacallsFromEnv", () => {
  const saved = { url: process.env.WACALLS_URL, token: process.env.WACALLS_API_TOKEN };
  afterEach(() => {
    if (saved.url === undefined) delete process.env.WACALLS_URL;
    else process.env.WACALLS_URL = saved.url;
    if (saved.token === undefined) delete process.env.WACALLS_API_TOKEN;
    else process.env.WACALLS_API_TOKEN = saved.token;
  });

  it("leva o token e o endereço", () => {
    process.env.WACALLS_API_TOKEN = "t";
    process.env.WACALLS_URL = "http://au-wacalls:8080/";
    expect(wacallsFromEnv(log)).toEqual({ token: "t", baseUrl: "http://au-wacalls:8080" });
    delete process.env.WACALLS_URL;
    expect(wacallsFromEnv(log)).toEqual({ token: "t", baseUrl: "http://wacalls:8080" });
  });

  it("endereço inválido: o motor se comporta como não configurado, sem derrubar o processo", () => {
    process.env.WACALLS_API_TOKEN = "t";
    process.env.WACALLS_URL = "http://u:p@wacalls:8080";
    expect(wacallsFromEnv(log)).toEqual({ token: "" });
  });
});

describe("organizationOfSession", () => {
  const id = "1b2c3d4e-0000-4000-8000-00000000abcd";
  it("só reconhece o nome exato que este processo cria", () => {
    expect(organizationOfSession(wacallsSessionName(id))).toBe(id);
  });

  it("outra caixa no prefixo ou no id não é sessão própria (pode ser de outro sistema)", () => {
    for (const name of [`DeskVoice_${id}`, `DESKVOICE_${id}`, `deskvoice_${id.toUpperCase()}`, `deskvoice_${id}x`, `org_${id}`, "", null, undefined]) {
      expect(organizationOfSession(name), String(name)).toBeNull();
    }
  });
});
