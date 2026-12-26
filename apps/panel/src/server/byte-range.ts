/**
 * O cabeçalho `Range` de um pedido de arquivo com `size` bytes. `null`: manda o arquivo inteiro (sem
 * cabeçalho, ou uma forma que não atendemos, como vários trechos: ignorar é o que a norma permite).
 */
export function parseByteRange(header: string | null, size: number): { start: number; end: number } | "unsatisfiable" | null {
  const match = /^bytes=(\d*)-(\d*)$/.exec(header?.trim() ?? "");
  if (!match || (match[1] === "" && match[2] === "")) return null;
  const last = size - 1;
  if (match[1] === "") {
    // `bytes=-500`: os últimos 500.
    const length = Number(match[2]);
    return length === 0 || size === 0 ? "unsatisfiable" : { start: Math.max(0, size - length), end: last };
  }
  const start = Number(match[1]);
  const end = match[2] === "" ? last : Math.min(Number(match[2]), last);
  if (start > last) return "unsatisfiable";
  return end < start ? null : { start, end };
}
