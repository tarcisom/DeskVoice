import { execFile } from "node:child_process";
import { ATTENDANT_MP3_BITRATE, ATTENDANT_MP3_SAMPLE_RATE } from "@deskvoice/core";

/** Roda um programa do sistema, sem shell. Existe para o teste não precisar do programa instalado. */
export type RunCommand = (command: string, args: readonly string[]) => Promise<void>;

/** Uma hora de conversa converte em segundos. Dez minutos é processo preso, e a tarefa volta à fila. */
const ENCODE_TIMEOUT_MS = 10 * 60 * 1000;

const runCommand: RunCommand = (command, args) =>
  new Promise((resolve, reject) => {
    execFile(command, [...args], { timeout: ENCODE_TIMEOUT_MS, windowsHide: true }, (error, _stdout, stderr) => {
      if (error) reject(new Error(`${command} failed: ${String(stderr).trim() || error.message}`));
      else resolve();
    });
  });

/**
 * Os argumentos do `lame` (instalado na imagem das rotinas, ver `Dockerfile`): taxa constante, para a
 * duração sair do tamanho do arquivo e o tocador avançar por `Range`; estéreo simples (`-m s`), para quem
 * ligou continuar à esquerda e o atendente à direita; 16 kHz, que é MPEG-2 e todo tocador aceita.
 */
export function lameArgs(wav: string, mp3: string): string[] {
  return ["--quiet", "--cbr", "-b", String(ATTENDANT_MP3_BITRATE / 1000), "-m", "s", "--resample", String(ATTENDANT_MP3_SAMPLE_RATE / 1000), wav, mp3];
}

/** Converte `wav` em `mp3`. Lança quando o programa falha, não existe ou passa do prazo. */
export async function encodeMp3(wav: string, mp3: string, run: RunCommand = runCommand): Promise<void> {
  await run("lame", lameArgs(wav, mp3));
}
