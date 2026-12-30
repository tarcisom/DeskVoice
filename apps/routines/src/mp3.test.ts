import { describe, expect, it } from "vitest";
import { encodeMp3, lameArgs } from "./mp3";

describe("o codificador MP3 da gravação do atendente", () => {
  it("chama o lame com taxa constante de 32 kbit/s, estéreo simples e 16 kHz", () => {
    expect(lameArgs("/recordings/o/c.attendant.wav", "/recordings/o/c.attendant.mp3.part")).toEqual([
      "--quiet",
      "--cbr",
      "-b",
      "32",
      "-m",
      "s",
      "--resample",
      "16",
      "/recordings/o/c.attendant.wav",
      "/recordings/o/c.attendant.mp3.part",
    ]);
  });

  it("roda um comando só, sem shell, e devolve quando ele termina", async () => {
    const calls: Array<[string, readonly string[]]> = [];
    await encodeMp3("a.wav", "b.mp3", async (command, args) => void calls.push([command, args]));
    expect(calls).toEqual([["lame", lameArgs("a.wav", "b.mp3")]]);
  });

  it("a falha do programa sobe para quem chamou", async () => {
    await expect(encodeMp3("a.wav", "b.mp3", () => Promise.reject(new Error("lame failed: unsupported audio format")))).rejects.toThrow("unsupported audio format");
  });
});
