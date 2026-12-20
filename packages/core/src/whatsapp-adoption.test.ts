import { describe, expect, it } from "vitest";
import { isAdoptableSessionName } from "./whatsapp-adoption";

// A forma do nome adotável, sem banco. O prefixo das sessões próprias da instalação é recusado em
// qualquer caixa: o WaCalls não distingue, e um `DeskVoice_<id>` passaria por sessão própria.
describe("nome de sessão adotável", () => {
  it("aceita o nome do outro sistema", () => {
    for (const name of ["org_1b2c", "a", "A-b_9", "x".repeat(100), "deskvoiceX", "my_deskvoice_1"]) expect(isAdoptableSessionName(name), name).toBe(true);
  });

  it("recusa o prefixo próprio em qualquer caixa, e o que está fora da forma", () => {
    const id = "00000000-0000-4000-8000-000000000000";
    for (const name of [`deskvoice_${id}`, `DeskVoice_${id}`, `DESKVOICE_${id}`, "dEsKvOiCe_x", "", "a b", "x".repeat(101), "org/x"]) {
      expect(isAdoptableSessionName(name), name).toBe(false);
    }
  });
});
