import { describe, expect, it } from "vitest";
import { conversionRunAt } from "./purge_attendant_recordings";

describe("purge_attendant_recordings: o estoque de WAV entra na fila aos poucos", () => {
  it("a primeira conversão é para já, e cada uma das outras um minuto depois da anterior", () => {
    const now = new Date("2031-03-01T09:00:00Z");
    expect([0, 1, 2, 60].map((index) => conversionRunAt(now, index).toISOString())).toEqual([
      "2031-03-01T09:00:00.000Z",
      "2031-03-01T09:01:00.000Z",
      "2031-03-01T09:02:00.000Z",
      "2031-03-01T10:00:00.000Z",
    ]);
  });
});
