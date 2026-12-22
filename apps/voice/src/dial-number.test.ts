import { describe, expect, it } from "vitest";
import { dialNumber, lineDialing } from "./dial-number";

const LINE = "+556934211129"; // DDD 69

describe("dialNumber", () => {
  it("internacional (padrão): os dígitos sem +, como sempre foi, e com + quando a linha pede (#675)", () => {
    expect(dialNumber("+5569984178237")).toBe("5569984178237");
    expect(dialNumber("+5569984178237", { format: "international" })).toBe("5569984178237");
    expect(dialNumber("+5569984178237", { keepPlus: true })).toBe("+5569984178237");
    expect(dialNumber("+14155550123", { keepPlus: true })).toBe("+14155550123");
    expect(dialNumber("+14155550123")).toBe("14155550123");
  });

  it("internacional com código: o código na frente e o + nunca vai", () => {
    expect(dialNumber("+5569984178237", { prefix: "0" })).toBe("05569984178237");
    expect(dialNumber("+5569984178237", { prefix: "0", keepPlus: true })).toBe("05569984178237");
    expect(dialNumber("+5569984178237", { prefix: "", keepPlus: true })).toBe("+5569984178237");
    expect(dialNumber("+5569984178237", { prefix: null })).toBe("5569984178237");
  });

  it("nacional: o destino brasileiro sem o 55 (DDD + número)", () => {
    expect(dialNumber("+5569984178237", { format: "national" })).toBe("69984178237");
    expect(dialNumber("+553133334444", { format: "national" })).toBe("3133334444");
    expect(dialNumber("+5569984178237", { format: "national", prefix: "0" })).toBe("069984178237");
    // O + não vale fora do internacional.
    expect(dialNumber("+5569984178237", { format: "national", keepPlus: true })).toBe("69984178237");
  });

  it("local: sem o DDD quando é o mesmo da linha (o caso real da CIP 850)", () => {
    expect(dialNumber("+5569984178237", { prefix: "0", format: "local", lineE164: LINE })).toBe("0984178237");
    expect(dialNumber("+5569984178237", { format: "local", lineE164: LINE })).toBe("984178237");
    expect(dialNumber("+556932221111", { format: "local", lineE164: LINE })).toBe("32221111");
    expect(dialNumber("+5569984178237", { prefix: "0", format: "local", lineE164: LINE, keepPlus: true })).toBe("0984178237");
  });

  it("local: outro DDD, ou linha sem número brasileiro conhecido, disca no formato nacional", () => {
    expect(dialNumber("+5531999998888", { prefix: "0", format: "local", lineE164: LINE })).toBe("031999998888");
    expect(dialNumber("+5569984178237", { format: "local", lineE164: null })).toBe("69984178237");
    expect(dialNumber("+5569984178237", { format: "local" })).toBe("69984178237");
    expect(dialNumber("+5569984178237", { format: "local", lineE164: "+14155550123" })).toBe("69984178237");
  });

  it("destino fora do Brasil fica nos dígitos internacionais em qualquer formato", () => {
    expect(dialNumber("+14155550123", { format: "national" })).toBe("14155550123");
    expect(dialNumber("+14155550123", { format: "local", lineE164: LINE })).toBe("14155550123");
    expect(dialNumber("+14155550123", { format: "local", lineE164: LINE, prefix: "0" })).toBe("014155550123");
    expect(dialNumber("+14155550123", { format: "national", keepPlus: true })).toBe("14155550123");
  });

  it("número de serviço não tem DDD: 0800/0300 ganham o zero, 4004/3003 vão como são", () => {
    expect(dialNumber("+558001234567", { format: "national" })).toBe("08001234567");
    expect(dialNumber("+553001234567", { format: "local", lineE164: LINE, prefix: "0" })).toBe("003001234567");
    expect(dialNumber("+5540041234", { format: "local", lineE164: LINE })).toBe("40041234");
  });
});

describe("lineDialing", () => {
  it("lê as colunas da linha", () => {
    expect(lineDialing({ dial_prefix: "0", number_format: "local", line_e164: LINE })).toEqual({ prefix: "0", format: "local", lineE164: LINE });
  });
});
