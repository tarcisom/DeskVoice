import { withBase } from "../ui/base-path";

/**
 * O ponto do servidor onde um caminho do painel ganha o prefixo de publicação (`PANEL_BASE_PATH`).
 * A fonte é a mesma da tela (`ui/base-path.ts`): sem caminho base, devolve o caminho sem mudar.
 * Todo redirect montado à mão (a entrada por passe, `auth/sso`) e todo link que o servidor devolve
 * passa por aqui. `path` começa em "/".
 */
export function panelPath(path: string): string {
  return withBase(path);
}
