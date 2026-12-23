import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { fakeFetch, fakeLookup } from "../../test/helpers";
import { fetch as undiciFetch } from "undici";
import { isPublicAddress, SafeFetchRedirectError, SafeFetchTimeoutError, safeFetch, UnsafeDestinationError } from "./safe-fetch";

const neverFetch: typeof fetch = async () => {
  throw new Error("fetch must not be called for a blocked destination");
};

describe("safeFetch", () => {
  it.each([
    ["loopback IPv4", "http://127.0.0.1/hook"],
    ["loopback escrito de outro jeito", "http://2130706433/hook"],
    ["rede privada 10.x", "http://10.1.2.3/hook"],
    ["rede privada 172.16.x", "http://172.16.0.9/hook"],
    ["rede privada 192.168.x", "https://192.168.0.10/hook"],
    ["metadados de nuvem", "http://169.254.169.254/latest/meta-data/"],
    ["endereço zero", "http://0.0.0.0/hook"],
    ["CGNAT", "http://100.64.0.1/hook"],
    ["loopback IPv6", "http://[::1]/hook"],
    ["IPv6 privado fd00::/8", "http://[fd00::1]/hook"],
    ["metadados de nuvem em IPv6", "http://[fd00:ec2::254]/hook"],
    ["link-local IPv6", "http://[fe80::1]/hook"],
    ["IPv4 embutido em IPv6", "http://[::ffff:127.0.0.1]/hook"],
    ["IPv4 privado embutido em IPv6", "http://[::ffff:10.0.0.1]/hook"],
    ["NAT64 de uso local", "http://[64:ff9b:1::a00:1]/hook"],
    ["6to4 com IPv4 embutido", "http://[2002:7f00:1::]/hook"],
    ["Teredo com IPv4 embutido", "http://[2001:0:7f00:1::]/hook"],
    ["IPv4 traduzido (SIIT)", "http://[::ffff:0:10.0.0.1]/hook"],
    ["site-local antigo", "http://[fec0::1]/hook"],
    ["prefixo de descarte", "http://[100::1]/hook"],
  ])("recusa %s sem abrir conexão", async (_label, url) => {
    await expect(safeFetch(url, {}, { fetch: neverFetch, lookup: fakeLookup() })).rejects.toThrow(UnsafeDestinationError);
  });

  it.each(["file:///etc/passwd", "ftp://example.com/x", "gopher://example.com/", "not a url"])("recusa %s: só http e https", async (url) => {
    await expect(safeFetch(url, {}, { fetch: neverFetch, lookup: fakeLookup() })).rejects.toThrow(UnsafeDestinationError);
  });

  it("recusa nome que resolve para IP privado, mesmo com um IP público junto", async () => {
    const lookup = fakeLookup({ "intranet.example.com": ["10.0.0.5"], "mixed.example.com": ["93.184.216.34", "127.0.0.1"], "v6.example.com": ["fd12::1"], "ghost.example.com": [] });
    for (const host of ["intranet.example.com", "mixed.example.com", "v6.example.com", "ghost.example.com"]) {
      await expect(safeFetch(`https://${host}/hook`, {}, { fetch: neverFetch, lookup }), host).rejects.toThrow(UnsafeDestinationError);
    }
  });

  it("recusa redirecionamento para destino privado, e não chama o destino", async () => {
    const { fetch, requests } = fakeFetch(() => new Response(null, { status: 302, headers: { location: "http://169.254.169.254/latest/meta-data/" } }));
    await expect(safeFetch("https://public.example.com/hook", { method: "POST", body: "{}" }, { fetch, lookup: fakeLookup() })).rejects.toThrow(UnsafeDestinationError);
    expect(requests.map((request) => request.url)).toEqual(["https://public.example.com/hook"]);
  });

  it("recusa redirecionamento para nome que resolve para IP privado", async () => {
    const { fetch, requests } = fakeFetch(() => new Response(null, { status: 307, headers: { location: "https://intranet.example.com/x" } }));
    const lookup = fakeLookup({ "intranet.example.com": ["192.168.1.1"] });
    await expect(safeFetch("https://public.example.com/hook", {}, { fetch, lookup })).rejects.toThrow(/intranet\.example\.com/);
    expect(requests).toHaveLength(1);
  });

  it("chama um destino público e devolve status e corpo", async () => {
    const { fetch, requests } = fakeFetch(() => new Response('{"received":true}', { status: 201 }));
    const response = await safeFetch(
      "https://hooks.example.com/in",
      { method: "POST", headers: { Authorization: "Bearer s3cret", "Content-Type": "application/json" }, body: '{"a":1}' },
      { fetch, lookup: fakeLookup() },
    );
    expect(response).toEqual({ status: 201, ok: true, body: '{"received":true}', truncated: false });
    expect(requests).toEqual([{ url: "https://hooks.example.com/in", method: "POST", headers: { authorization: "Bearer s3cret", "content-type": "application/json" }, body: { a: 1 } }]);
  });

  it("aceita IP público literal sem consultar DNS", async () => {
    const { fetch } = fakeFetch();
    const lookup = async (): Promise<string[]> => {
      throw new Error("lookup must not be called for an IP literal");
    };
    expect((await safeFetch("http://93.184.216.34/x", {}, { fetch, lookup })).ok).toBe(true);
    expect((await safeFetch("http://[2606:2800:220:1:248:1893:25c8:1946]/x", {}, { fetch, lookup })).ok).toBe(true);
  });

  it("segue redirecionamento público, sem levar a credencial para outra origem", async () => {
    const { fetch, requests } = fakeFetch((request) =>
      request.url === "https://a.example.com/start" ? new Response(null, { status: 302, headers: { location: "https://b.example.com/end" } }) : new Response("done"),
    );
    const response = await safeFetch("https://a.example.com/start", { method: "POST", headers: { Authorization: "Bearer s3cret" }, body: "{}" }, { fetch, lookup: fakeLookup() });
    expect(response.body).toBe("done");
    expect(requests[1]).toEqual({ url: "https://b.example.com/end", method: "GET", headers: {}, body: undefined });
  });

  it("desiste depois de três redirecionamentos", async () => {
    let hop = 0;
    const { fetch, requests } = fakeFetch(() => new Response(null, { status: 308, headers: { location: `https://public.example.com/${++hop}` } }));
    await expect(safeFetch("https://public.example.com/0", {}, { fetch, lookup: fakeLookup() })).rejects.toThrow(/Too many redirects/);
    expect(requests).toHaveLength(4);
  });

  it("corta a resposta em 16 KB", async () => {
    const { fetch } = fakeFetch(() => new Response("x".repeat(40_000)));
    const response = await safeFetch("https://public.example.com/big", {}, { fetch, lookup: fakeLookup() });
    expect(response.body).toHaveLength(16 * 1024);
    expect(response.truncated).toBe(true);
  });

  it("passa ao fetch um sinal de tempo limite e nunca segue redirecionamento sozinho", async () => {
    let seen: RequestInit | undefined;
    const fetch: typeof globalThis.fetch = async (_input, init) => {
      seen = init;
      return new Response("ok");
    };
    await safeFetch("https://public.example.com/x", {}, { fetch, lookup: fakeLookup() });
    expect(seen?.redirect).toBe("manual");
    expect(seen?.signal).toBeInstanceOf(AbortSignal);
  });

  it("aborta quando o destino passa do tempo limite", async () => {
    const fetch: typeof globalThis.fetch = (_input, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
      });
    await expect(safeFetch("https://slow.example.com/x", {}, { fetch, lookup: fakeLookup(), timeoutMs: 1 })).rejects.toThrow(SafeFetchTimeoutError);
  });

  it("prazo que passa durante a leitura do corpo também é tempo esgotado", async () => {
    const fetch: typeof globalThis.fetch = async (_input, init) =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode("começo"));
            init?.signal?.addEventListener("abort", () => controller.error(init.signal?.reason));
          },
        }),
      );
    await expect(safeFetch("https://slow-body.example.com/x", {}, { fetch, lookup: fakeLookup(), timeoutMs: 5 })).rejects.toThrow(SafeFetchTimeoutError);
  });

  it("falha de rede e destino recusado não viram tempo esgotado", async () => {
    const down: typeof globalThis.fetch = async () => {
      throw new TypeError("fetch failed");
    };
    const error = await safeFetch("https://down.example.com/x", {}, { fetch: down, lookup: fakeLookup() }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(TypeError);
    expect(error).not.toBeInstanceOf(SafeFetchTimeoutError);
    await expect(safeFetch("http://10.0.0.1/x", {}, { fetch: neverFetch, lookup: fakeLookup(), timeoutMs: 1 })).rejects.toThrow(UnsafeDestinationError);
  });

  it("destino recusado pela guarda depois de o prazo esgotar segue recusado, e não vira tempo esgotado", async () => {
    // Como o undici faz quando o `guardedLookup` recusa na conexão: embrulha em "fetch failed".
    // A recusa chega só depois do prazo, com o sinal já abortado.
    const lateRefusal: typeof globalThis.fetch = async () => {
      await new Promise((resolve) => setTimeout(resolve, 30));
      throw new TypeError("fetch failed", { cause: new UnsafeDestinationError("late.example.com resolves to non-public address 10.0.0.1") });
    };
    const error = await safeFetch("https://late.example.com/x", {}, { fetch: lateRefusal, lookup: fakeLookup(), timeoutMs: 5 }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(UnsafeDestinationError);
    expect(error).not.toBeInstanceOf(SafeFetchTimeoutError);
  });
});

describe("safeFetch: as opções do cliente MCP", () => {
  it("sem as opções novas, tudo segue como antes: segue o redirecionamento e a resposta não traz cabeçalhos", async () => {
    const { fetch, requests } = fakeFetch((request) =>
      request.url === "https://a.example.com/start" ? new Response(null, { status: 307, headers: { location: "/end" } }) : new Response("fim", { headers: { "x-extra": "1" } }),
    );
    const response = await safeFetch("https://a.example.com/start", { method: "POST", headers: { Authorization: "Bearer s3cret" }, body: "{}" }, { fetch, lookup: fakeLookup() });
    expect(response).toEqual({ status: 200, ok: true, body: "fim", truncated: false });
    expect(requests.map((request) => request.url)).toEqual(["https://a.example.com/start", "https://a.example.com/end"]);
  });

  it.each([301, 302, 303, 307, 308])("redirect: error recusa %i, para a mesma origem e para outra, sem segundo pedido", async (status) => {
    for (const location of ["/outro", "https://b.example.com/x"]) {
      const { fetch, requests } = fakeFetch(() => new Response(null, { status, headers: { location } }));
      const error = await safeFetch("https://a.example.com/mcp", { method: "POST", body: "{}" }, { fetch, lookup: fakeLookup(), redirect: "error" }).catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(SafeFetchRedirectError);
      expect(error).toMatchObject({ status, location });
      expect(requests).toHaveLength(1);
    }
  });

  it("redirect: error deixa passar 3xx sem Location, como antes", async () => {
    const { fetch } = fakeFetch(() => new Response(null, { status: 304 }));
    expect((await safeFetch("https://a.example.com/x", {}, { fetch, lookup: fakeLookup(), redirect: "error" })).status).toBe(304);
  });

  it("stopWhen encerra a leitura sem esperar o fluxo fechar, e o teto vale antes dela", async () => {
    let cancelled = false;
    const open = (chunks: string[]): typeof globalThis.fetch => async () =>
      new Response(
        new ReadableStream({
          start(controller) {
            for (const chunk of chunks) controller.enqueue(new TextEncoder().encode(chunk));
          },
          cancel() {
            cancelled = true;
          },
        }),
      );
    const seen: string[] = [];
    const response = await safeFetch("https://a.example.com/x", {}, { fetch: open(["pri", "meiro|", "resto"]), lookup: fakeLookup(), stopWhen: (body) => (seen.push(body), body.includes("|")) });
    expect(response).toEqual({ status: 200, ok: true, body: "primeiro|", truncated: false });
    expect(seen).toEqual(["pri", "primeiro|"]);
    expect(cancelled).toBe(true);
    // O pedaço que passa do teto é corte, mesmo que a condição dissesse para parar.
    const big = await safeFetch("https://a.example.com/x", {}, { fetch: open(["x".repeat(20_000) + "|"]), lookup: fakeLookup(), stopWhen: (body) => body.includes("|") });
    expect(big.truncated).toBe(true);
  });

  it("responseHeaders devolve só os cabeçalhos pedidos", async () => {
    const { fetch } = fakeFetch(() => new Response("{}", { headers: { "content-type": "application/json", "Mcp-Session-Id": "abc", "set-cookie": "x=1" } }));
    const response = await safeFetch("https://a.example.com/x", {}, { fetch, lookup: fakeLookup(), responseHeaders: ["content-type", "Mcp-Session-Id", "x-ausente"] });
    expect(response.headers).toEqual({ "content-type": "application/json", "mcp-session-id": "abc" });
  });
});

describe("isPublicAddress", () => {
  it("separa público de interno", () => {
    expect(["8.8.8.8", "93.184.216.34", "172.32.0.1", "2001:4860:4860::8888"].map(isPublicAddress)).toEqual([true, true, true, true]);
    // As faixas que embutem ou imitam endereço interno são recusadas; o vizinho imediato de cada
    // uma continua público, para a lista não engolir mais do que diz.
    expect(["::ffff:0:10.0.0.1", "::ffff:0:8.8.8.8", "fec0::1", "feff:ffff::1", "100::1", "100:0:0:0:ffff::1"].map(isPublicAddress)).toEqual([false, false, false, false, false, false]);
    expect(["::fffe:0:10.0.0.1", "100:0:0:1::1", "64:ff9b:2::1", "2003::1", "2001:1::1"].map(isPublicAddress)).toEqual([true, true, true, true, true]);
    expect(["172.31.255.255", "224.0.0.1", "255.255.255.255", "::", "ff02::1", "not-an-ip", "64:ff9b:1::a00:1", "2002:7f00:1::", "2001:0:7f00:1::"].map(isPublicAddress)).toEqual([false, false, false, false, false, false, false, false, false]);
  });
});

// Sem `fetch` injetado: o caminho de produção, com o agente do undici, contra um servidor local.
describe("safeFetch pelo undici (conexão presa ao endereço conferido)", () => {
  let server: Server;
  let port: number;
  let hits = 0;

  beforeAll(async () => {
    server = createServer((request, response) => {
      if (request.url === "/drip") {
        // Manda os cabeçalhos e depois só um byte a cada 20 ms, sem nunca terminar.
        response.writeHead(200, { "content-type": "text/event-stream" });
        const timer = setInterval(() => response.write(":"), 20);
        response.on("close", () => clearInterval(timer));
        return;
      }
      hits += 1;
      response.end("segredo interno");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    port = (server.address() as AddressInfo).port;
  });
  afterAll(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });

  it("o servidor local responde a um cliente comum (o teste não passa por ele estar fora do ar)", async () => {
    const before = hits;
    expect(await (await fetch(`http://127.0.0.1:${port}/`)).text()).toBe("segredo interno");
    expect(hits).toBe(before + 1);
  });

  it("a origem confiável é a única que chega a um endereço interno, pelo undici de verdade", async () => {
    const lookup = fakeLookup({ "au.example.com": ["127.0.0.1"], "outro.example.com": ["127.0.0.1"] });
    const trustedOrigin = `http://au.example.com:${port}`;
    expect((await safeFetch(`${trustedOrigin}/x`, {}, { lookup, trustedOrigin })).body).toBe("segredo interno");
    const before = hits;
    for (const url of [`http://outro.example.com:${port}/x`, `http://au.example.com:${port + 1}/x`, `https://au.example.com:${port}/x`, `http://127.0.0.1:${port}/x`]) {
      await expect(safeFetch(url, {}, { lookup, trustedOrigin }), url).rejects.toThrow(UnsafeDestinationError);
    }
    await expect(safeFetch(`${trustedOrigin}/x`, {}, { lookup })).rejects.toThrow(UnsafeDestinationError);
    expect(hits).toBe(before);
  });

  it("o prazo interrompe, pelo undici de verdade, a leitura de um corpo que goteja", async () => {
    // O `fetch` injetado é o do undici sem guarda, para alcançar o servidor local: o que se mede é
    // o sinal do prazo parando a leitura do corpo, já com os cabeçalhos recebidos.
    const viaLocal: typeof globalThis.fetch = (input, init) =>
      undiciFetch(String(input).replace("drip.example.com", `127.0.0.1:${port}`), init as Parameters<typeof undiciFetch>[1]) as unknown as Promise<Response>;
    await expect(safeFetch("http://drip.example.com/drip", {}, { fetch: viaLocal, lookup: fakeLookup(), timeoutMs: 150 })).rejects.toThrow(SafeFetchTimeoutError);
  });

  it("recusa host que resolve para 127.0.0.1 antes de qualquer conexão chegar ao servidor", async () => {
    const before = hits;
    await expect(safeFetch(`http://internal.test:${port}/`, {}, { lookup: async () => ["127.0.0.1"] })).rejects.toThrow(UnsafeDestinationError);
    expect(hits).toBe(before);
  });

  it("rebinding: DNS que responde público na conferência e privado na conexão não alcança o servidor local", async () => {
    const before = hits;
    const answers: string[][] = [];
    const lookup = async (): Promise<string[]> => {
      const answer = answers.length === 0 ? ["93.184.216.34"] : ["127.0.0.1"];
      answers.push(answer);
      return answer;
    };
    await expect(safeFetch(`http://rebind.test:${port}/`, {}, { lookup })).rejects.toThrow(UnsafeDestinationError);
    // A segunda consulta é a do socket: prova que a recusa veio da guarda na conexão.
    expect(answers).toEqual([["93.184.216.34"], ["127.0.0.1"]]);
    expect(hits).toBe(before);
  });
});
