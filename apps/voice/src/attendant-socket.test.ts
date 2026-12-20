import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import WebSocket, { WebSocketServer } from "ws";
import { ATTENDANT_FRAME_BYTES } from "./attendant-audio";
import { createAttendantSocket, type AttendantSocket } from "./attendant-socket";
import { silentLogger } from "./log";
import { waitFor } from "./testing/helpers";

let cleanup: Array<() => void> = [];
afterEach(() => {
  for (const fn of cleanup) fn();
  cleanup = [];
});

async function pair(now: () => number) {
  const http = createServer();
  const wss = new WebSocketServer({ server: http });
  await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
  cleanup.push(() => http.close());
  const accepted = new Promise<AttendantSocket>((resolve) => wss.on("connection", (ws) => resolve(createAttendantSocket(ws, { now, log: silentLogger, callId: "c1" }))));
  const client = new WebSocket(`ws://127.0.0.1:${(http.address() as AddressInfo).port}`);
  cleanup.push(() => client.terminate());
  const texts: unknown[] = [];
  client.on("message", (data: Buffer, binary: boolean) => {
    if (!binary) texts.push(JSON.parse(data.toString()));
  });
  const closed = new Promise<number>((resolve) => client.on("close", (code) => resolve(code)));
  await new Promise((resolve) => client.once("open", resolve));
  return { server: await accepted, client, texts, closed };
}

describe("socket do atendente (§5.2)", () => {
  it("manda ringing, connected e ended, e fecha com 1000", async () => {
    const { server, texts, closed } = await pair(() => 0);
    server.ringing();
    server.connected();
    server.end("completed", "attendant_hangup");
    expect(await closed).toBe(1000);
    expect(texts).toEqual([{ type: "ringing" }, { type: "connected" }, { type: "ended", status: "completed", reason: "attendant_hangup" }]);
  });

  it("entrega quadros de 640 bytes; mudo vira silêncio; hangup avisa", async () => {
    const { server, client } = await pair(() => 0);
    const got: Buffer[] = [];
    let hung = false;
    server.onAudio((frame) => got.push(frame));
    server.onHangup(() => (hung = true));
    client.send(Buffer.alloc(ATTENDANT_FRAME_BYTES, 1));
    await waitFor(() => got.length === 1, "one frame");
    client.send(JSON.stringify({ type: "mute", on: true }));
    await waitFor(() => server.muted(), "mute on");
    client.send(Buffer.alloc(ATTENDANT_FRAME_BYTES, 1));
    await waitFor(() => got.length === 2, "the muted frame");
    // Mudo: o quadro chega como silêncio, para o relógio de quem ligou não pular.
    expect(got[1]?.every((byte) => byte === 0)).toBe(true);
    client.send(JSON.stringify({ type: "mute", on: false }));
    await waitFor(() => !server.muted(), "mute off");
    client.send(JSON.stringify({ type: "hangup" }));
    await waitFor(() => hung, "hangup");
  });

  it("fecha com 4400 quem manda muito acima do tempo real", async () => {
    const { client, closed } = await pair(() => 0);
    // 32 000 B/s × 2 × 5 s de rajada = 320 000 bytes = 500 quadros. Passar disso no instante zero.
    for (let i = 0; i < 520; i++) client.send(Buffer.alloc(ATTENDANT_FRAME_BYTES));
    expect(await closed).toBe(4400);
  });

  it("supersede fecha com 4409 e não avisa hangup nem lost", async () => {
    const { server, closed } = await pair(() => 0);
    let hung = false;
    let lost = false;
    server.onHangup(() => (hung = true));
    server.onLost(() => (lost = true));
    server.supersede();
    expect(await closed).toBe(4409);
    expect(hung).toBe(false);
    expect(lost).toBe(false);
  });

  it("o socket que cai sem a mensagem hangup (recarregar, rede) avisa lost, não hangup", async () => {
    const { server, client } = await pair(() => 0);
    let hung = false;
    let lost = 0;
    server.onHangup(() => (hung = true));
    server.onLost(() => lost++);
    client.terminate();
    await waitFor(() => lost === 1, "lost");
    expect(hung).toBe(false);
  });

  it("hangup e depois o fechamento: avisa hangup uma vez e nunca lost", async () => {
    const { server, client, closed } = await pair(() => 0);
    let hung = 0;
    let lost = false;
    server.onHangup(() => hung++);
    server.onLost(() => (lost = true));
    client.send(JSON.stringify({ type: "hangup" }));
    await waitFor(() => hung === 1, "hangup");
    client.close();
    await closed;
    await new Promise((resolve) => setImmediate(resolve));
    expect(hung).toBe(1);
    expect(lost).toBe(false);
  });

  it("o fechamento pedido por end não é notícia", async () => {
    const { server, closed } = await pair(() => 0);
    let lost = false;
    server.onLost(() => (lost = true));
    server.end("completed", "attendant_hangup");
    expect(await closed).toBe(1000);
    await new Promise((resolve) => setImmediate(resolve));
    expect(lost).toBe(false);
  });

  it("quadro com tamanho errado fecha com 4400", async () => {
    const { client, closed } = await pair(() => 0);
    client.send(Buffer.alloc(100));
    expect(await closed).toBe(4400);
  });
});
