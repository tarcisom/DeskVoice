/**
 * O caminho base em que o painel é publicado (`PANEL_BASE_PATH`, por exemplo `/voz`), ou `""` na
 * raiz. O Next grava o valor na construção (`env` em next.config.ts), então tela e servidor leem a
 * mesma fonte. `<Link>`, `redirect()` e `router.*` já saem prefixados pelo Next; o que precisa
 * passar por aqui é o caminho que o Next não vê: `fetch`, `EventSource`, `<audio src>`,
 * `window.location`, o cabeçalho `location` montado à mão e o link absoluto que o servidor devolve.
 *
 * Lido a cada chamada (e não uma vez no carregamento) para os testes poderem trocar o modo.
 */
export function basePath(): string {
  const raw = process.env.NEXT_PUBLIC_PANEL_BASE_PATH ?? "";
  return raw === "/" ? "" : raw.replace(/\/+$/, "");
}

/** Prefixa `path` com o caminho base, uma vez só. Sem caminho base, devolve `path` como veio. */
export function withBase(path: string): string {
  const base = basePath();
  if (!base || path === base || path.startsWith(`${base}/`) || path.startsWith(`${base}?`)) return path;
  return `${base}${path.startsWith("/") ? "" : "/"}${path}`;
}
