/**
 * Gera o aviso "Esta ligação será gravada." da conversa com o atendente
 * (apps/voice/assets/attendant-recording-notice/<idioma>.wav), recortado do aviso da caixa postal, que
 * já diz a frase: mesma voz, mesma licença (CREDITS.md) e nada a sintetizar.
 *
 * Os cortes caem nas pausas entre as frases, medidas em 2026-12-25. Se o aviso da caixa postal for
 * regravado, meça de novo. Uso: npx tsx scripts/aviso-de-gravacao-do-atendente/gerar.ts
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseRecordedSpeech, recordedSpeechWav } from "../../packages/core/src/recorded-speech";

const ASSETS = fileURLToPath(new URL("../../apps/voice/assets/", import.meta.url));
const BYTES_PER_MS = 16; // PCM16 mono a 8 kHz
const FADE_SAMPLES = 80; // 10 ms: a borda do corte não estala
const PAD_MS = 200;

/** Início e fim da frase do meio, em milissegundos do arquivo de origem. */
const SENTENCE = { "pt-BR": [2640, 4420], en: [2060, 3750], es: [2650, 4240] } as const;

mkdirSync(`${ASSETS}attendant-recording-notice`, { recursive: true });
for (const [language, [from, to]] of Object.entries(SENTENCE)) {
  const source = parseRecordedSpeech(readFileSync(`${ASSETS}voicemail-notice/${language}.wav`), language);
  const cut = Buffer.from(source.subarray(from * BYTES_PER_MS, to * BYTES_PER_MS));
  for (let i = 0; i < FADE_SAMPLES; i++) {
    const tail = cut.length - 2 - i * 2;
    cut.writeInt16LE(Math.round((cut.readInt16LE(i * 2) * i) / FADE_SAMPLES), i * 2);
    cut.writeInt16LE(Math.round((cut.readInt16LE(tail) * i) / FADE_SAMPLES), tail);
  }
  const pad = Buffer.alloc(PAD_MS * BYTES_PER_MS);
  writeFileSync(`${ASSETS}attendant-recording-notice/${language}.wav`, recordedSpeechWav(Buffer.concat([pad, cut, pad])));
}
