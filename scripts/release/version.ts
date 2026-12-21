/**
 * Do efeito declarado ao número da versão. Ninguém digita o número.
 *
 * "Exige ação do operador" NÃO é o número: é um campo à parte (`requiresOperatorAction`), que a
 * nota de versão destaca. Major só sai por decisão explícita de quem corta (`--major`).
 */
import type { Fragment, Impact } from "./fragment";

export type Bump = "patch" | "minor" | "major";

/** Fonte única da régua. */
export const BUMP_BY_IMPACT = {
  nothing_changes: "patch",
  new_capability: "minor",
  operator_action: "minor",
} as const satisfies Record<Impact, Bump>;

export function computeBump(impacts: readonly Impact[], majorRequested = false): Bump {
  // Sem fragmento não há resposta: devolver `patch` seria inventar uma versão que ninguém descreveu.
  if (impacts.length === 0) throw new Error("nenhum fragmento em `.changes/`: não há versão a cortar");
  if (majorRequested) return "major";
  return impacts.some((impact) => BUMP_BY_IMPACT[impact] === "minor") ? "minor" : "patch";
}

/**
 * Sem `pre`, sobe a base pela régua (uma base com sufixo, `0.67.0-au.3`, sobe como `0.67.0`).
 *
 * Com `pre` (`cut --pre au`), é a pré-versão do fork sobre a mesma base: a base não muda e só o contador sobe
 * (`0.67.0` → `0.67.0-au.1` → `0.67.0-au.2`). O fork publica as mudanças dele sobre a versão do projeto que
 * incorporou, e o número do projeto só muda quando ele incorpora a versão seguinte. O `bump` continua calculado e
 * impresso: diz o peso das mudanças, não o número.
 */
export function nextVersion(current: string, bump: Bump, pre?: string): string {
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.]+))?$/.exec(current.trim());
  if (!match) throw new Error(`versão base não é X.Y.Z: \`${current}\``);
  const [major, minor, patch] = [Number(match[1]), Number(match[2]), Number(match[3])];
  if (pre !== undefined) {
    if (!/^[a-z][a-z0-9]*$/.test(pre)) throw new Error(`sufixo de pré-versão inválido (use letras minúsculas e dígitos): \`${pre}\``);
    const counter = new RegExp(`^${pre}\\.(\\d+)$`).exec(match[4] ?? "");
    return `${major}.${minor}.${patch}-${pre}.${counter ? Number(counter[1]) + 1 : 1}`;
  }
  if (bump === "major") return `${major + 1}.0.0`;
  if (bump === "minor") return `${major}.${minor + 1}.0`;
  return `${major}.${minor}.${patch + 1}`;
}

export function requiresOperatorAction(fragments: readonly Fragment[]): boolean {
  return fragments.some((fragment) => fragment.impact === "operator_action");
}
