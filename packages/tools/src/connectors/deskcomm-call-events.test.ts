import { describe, expect, it, vi } from "vitest";
import type { AttendantEventBody } from "@deskvoice/core";
import { fakeFetch, fakeLookup } from "../../test/helpers";
import { postCallEventToDeskcomm } from "./deskcomm-call-events";
import type { WhatsAppConnector } from "./whatsapp";

const AU: WhatsAppConnector = { type: "deskcomm", url: "https://intermediario.exemplo.com/wa", token: "dsk_teste", crmUrl: "https://au.exemplo.com" };
const BODY: AttendantEventBody = {
  callId: "c0000000-0000-4000-8000-000000000001",
  seq: 2,
  type: "claimed",
  at: "2026-12-20T12:00:00.000Z",
  direction: "inbound",
  from: "+5531999990001",
  to: "+553130000001",
  origin: "line",
  userId: "u-1",
  reason: null,
  summary: null,
  contactRef: null, recorded: false,
};

describe("eventos de chamada para o AU", () => {
  it("manda o corpo do contrato, com o token dsk_ e a chave de idempotência", async () => {
    const net = fakeFetch(() => new Response("{}", { status: 202 }));
    expect(await postCallEventToDeskcomm(AU, BODY, { fetch: net.fetch, lookup: fakeLookup() })).toEqual({ ok: true, status: 202 });
    expect(net.requests).toEqual([
      {
        url: "https://au.exemplo.com/api/v1/voz/eventos-chamada",
        method: "POST",
        headers: expect.objectContaining({ authorization: "Bearer dsk_teste", "content-type": "application/json", "idempotency-key": `${BODY.callId}:claimed:2` }),
        body: BODY,
      },
    ]);
  });

  it("AU na mesma máquina (o domínio público resolve para dentro): o evento sai; com outra PUBLIC_URL, não", async () => {
    const lookup = fakeLookup({ "au.exemplo.com": ["172.20.0.8"] });
    try {
      vi.stubEnv("PUBLIC_URL", "https://au.exemplo.com");
      expect(await postCallEventToDeskcomm(AU, BODY, { fetch: fakeFetch(() => new Response("{}", { status: 200 })).fetch, lookup })).toEqual({ ok: true, status: 200 });
      vi.stubEnv("PUBLIC_URL", "https://voz.exemplo.com");
      expect(await postCallEventToDeskcomm(AU, BODY, { fetch: fakeFetch().fetch, lookup })).toEqual({ ok: false, reason: "unreachable", retry: true });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("sem conector deskcomm com endereço do AU, não manda nada", async () => {
    const net = fakeFetch();
    const noCrm: WhatsAppConnector = { type: "deskcomm", url: "https://intermediario.exemplo.com/wa", token: "dsk_teste" };
    expect(await postCallEventToDeskcomm(null, BODY, { fetch: net.fetch, lookup: fakeLookup() })).toEqual({ ok: false, reason: "no_crm", retry: false });
    expect(await postCallEventToDeskcomm(noCrm, BODY, { fetch: net.fetch, lookup: fakeLookup() })).toEqual({ ok: false, reason: "no_crm", retry: false });
    expect(net.requests).toEqual([]);
  });

  it("5xx, 408 e 429 repetem; os outros 4xx não", async () => {
    for (const [status, retry] of [[503, true], [429, true], [408, true], [400, false], [401, false], [404, false]] as const) {
      const net = fakeFetch(() => new Response("", { status }));
      expect(await postCallEventToDeskcomm(AU, BODY, { fetch: net.fetch, lookup: fakeLookup() })).toEqual({ ok: false, reason: "http", status, retry });
    }
  });
});
