import { describe, expect, it } from "vitest";
import type { Fragment } from "./fragment";
import { computeBump, nextVersion, requiresOperatorAction } from "./version";

describe("computeBump", () => {
  it("só conserto é patch", () => {
    expect(computeBump(["nothing_changes", "nothing_changes"])).toBe("patch");
  });

  it("capacidade nova é minor", () => {
    expect(computeBump(["nothing_changes", "new_capability"])).toBe("minor");
  });

  it("ação do operador é minor, nunca major", () => {
    expect(computeBump(["operator_action"])).toBe("minor");
  });

  it("major só por pedido explícito", () => {
    expect(computeBump(["nothing_changes"], true)).toBe("major");
  });

  it("recusa cortar sem fragmento, mesmo com pedido de major", () => {
    expect(() => computeBump([], true)).toThrow(/nenhum fragmento/);
  });
});

describe("nextVersion", () => {
  it.each([
    ["0.0.0", "minor", "0.1.0"],
    ["1.4.2", "patch", "1.4.3"],
    ["1.4.2", "minor", "1.5.0"],
    ["v1.4.2", "major", "2.0.0"],
  ] as const)("%s + %s = %s", (current, bump, expected) => {
    expect(nextVersion(current, bump)).toBe(expected);
  });

  it("recusa versão que não é X.Y.Z", () => {
    expect(() => nextVersion("1.4", "patch")).toThrow(/X\.Y\.Z/);
  });

  it.each([
    ["0.67.0", "minor", "0.67.0-au.1"],
    ["0.67.0-au.1", "patch", "0.67.0-au.2"],
    ["0.67.0-au.9", "minor", "0.67.0-au.10"],
    ["0.67.0-rc.3", "patch", "0.67.0-au.1"],
  ] as const)("pré-versão do fork: %s + %s com --pre au = %s (a base não muda)", (current, bump, expected) => {
    expect(nextVersion(current, bump, "au")).toBe(expected);
  });

  it("sem --pre, a versão com sufixo sobe a base", () => {
    expect(nextVersion("0.67.0-au.3", "patch")).toBe("0.67.1");
    expect(nextVersion("0.67.0-au.3", "minor")).toBe("0.68.0");
  });

  it("recusa sufixo de pré-versão fora de [a-z][a-z0-9]*", () => {
    expect(() => nextVersion("0.67.0", "patch", "AU.1")).toThrow(/pré-versão/);
  });
});

describe("requiresOperatorAction", () => {
  const base: Fragment = { file: "a.md", impact: "new_capability", section: "added", title: "T", body: "B", attention: null };

  it("é um campo separado do número", () => {
    expect(requiresOperatorAction([base])).toBe(false);
    expect(requiresOperatorAction([base, { ...base, impact: "operator_action", attention: "Faça X." }])).toBe(true);
  });
});
