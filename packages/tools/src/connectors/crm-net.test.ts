import { describe, expect, it } from "vitest";
import { crmNet } from "./crm-net";

describe("crmNet", () => {
  it("libera só a origem da própria instalação", () => {
    expect(crmNet("https://au.exemplo.com/x", {}, "https://au.exemplo.com")).toEqual({ trustedOrigin: "https://au.exemplo.com" });
    for (const other of ["http://au.exemplo.com", "https://au.exemplo.com:8443", "https://outro.exemplo.com", "http://voz-banco:5432", "nada"]) {
      expect(crmNet(other, {}, "https://au.exemplo.com"), other).toEqual({});
    }
    for (const missing of ["", "nada"]) expect(crmNet("https://au.exemplo.com", {}, missing)).toEqual({});
  });
});
