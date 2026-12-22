import { describe, expect, it } from "vitest";
import { trunkCreate, trunkPatch } from "./shapes";

// A linha que passa por uma central telefônica (PABX): o código de rota e o formato do número discado.
describe("código e formato de discagem da linha", () => {
  const base = { name: "CIP 850", host: "203.0.113.85", authMode: "ip" as const };

  it("aceita o código com dígitos, * e #, até 6 caracteres, aparado", () => {
    for (const code of ["0", "9", "*55", "#1", "123456", " 0 "]) {
      expect(trunkPatch.parse({ dialPrefix: code }).dialPrefix).toBe(code.trim());
    }
  });

  it("vazio ou nulo limpa o código; sem o campo, nada muda", () => {
    expect(trunkPatch.parse({ dialPrefix: "" }).dialPrefix).toBeNull();
    expect(trunkPatch.parse({ dialPrefix: null }).dialPrefix).toBeNull();
    expect(trunkPatch.parse({}).dialPrefix).toBeUndefined();
  });

  it("recusa o código que não é de discagem ou que quebraria a configuração", () => {
    for (const code of ["0a", "1234567", "0\n[evil]", "0;", "+0", "0 0"]) {
      expect(trunkPatch.safeParse({ dialPrefix: code }).success, code).toBe(false);
    }
  });

  it("o formato é internacional, nacional ou local", () => {
    for (const format of ["international", "national", "local"]) expect(trunkPatch.parse({ numberFormat: format }).numberFormat).toBe(format);
    for (const format of ["e164", "", "LOCAL", null]) expect(trunkPatch.safeParse({ numberFormat: format }).success).toBe(false);
  });

  it("a linha nova não precisa dos campos", () => {
    const parsed = trunkCreate.parse(base);
    expect(parsed.dialPrefix).toBeUndefined();
    expect(parsed.numberFormat).toBeUndefined();
    expect(trunkCreate.parse({ ...base, dialPrefix: "0", numberFormat: "local" })).toMatchObject({ dialPrefix: "0", numberFormat: "local" });
  });
});
