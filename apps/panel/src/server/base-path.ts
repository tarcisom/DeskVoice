/**
 * O ÚNICO ponto onde um caminho do painel ganha o prefixo de publicação (`PANEL_BASE_PATH`). Hoje o
 * painel sai na raiz e o prefixo é vazio; a Tarefa A6 troca o corpo desta função e todo redirect que
 * a usa (a entrada por passe, `auth/sso`) passa a sair já prefixado. `path` começa em "/".
 */
export function panelPath(path: string): string {
  return path;
}
