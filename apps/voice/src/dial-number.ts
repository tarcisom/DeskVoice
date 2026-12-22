/**
 * O número que vai no destino da discagem (`PJSIP/<número>@<endpoint>`), conforme a linha.
 *
 * A linha direta da operadora recebe o E.164 sem o `+` (ou com ele, na linha da Twilio: ver `dialString`). A linha
 * que passa por uma central telefônica (PABX, como a Intelbras CIP 850) pede um código de rota antes (em geral `0`)
 * e o número no formato nacional ou local: a CIP discou `0984178237` (rota 0 + número local, mesmo DDD 69 da linha)
 * e completou, numa instalação real em 21/12/2026. `trunks.dial_prefix` e `trunks.number_format` dizem como.
 */
import type { OrgQuery } from "@deskvoice/core";

export type NumberFormat = "international" | "national" | "local";
export const NUMBER_FORMATS: readonly NumberFormat[] = ["international", "national", "local"];

export interface DialOptions {
  /** O E.164 inteiro, com `+` (a linha com `outbound_host`, #675). Só vale no formato internacional sem código. */
  keepPlus?: boolean;
  /** O código que a central pede antes do número (`0`); nulo ou vazio, nada vai na frente. */
  prefix?: string | null;
  /** Como o destino brasileiro é discado; sem valor, `international`, como sempre foi. */
  format?: NumberFormat;
  /** O número da linha, de onde sai o DDD do formato `local`. Só conta quando é brasileiro (+55). */
  lineE164?: string | null;
}

// O DDD e o número de assinante (celular com 9 dígitos começando por 9, fixo com 8). Sem isso o destino brasileiro é
// de serviço (0800, 0300, 4004, 3003), que não tem DDD.
const BR_SUBSCRIBER = /^([1-9][1-9])(\d{8,9})$/;
// 0800 e 0300 chegam ao E.164 sem o zero (`+55800...`): na discagem nacional o zero volta.
const BR_ZERO_SERVICE = /^[38]00\d{7}$/;

const areaCodeOf = (e164: string | null | undefined): string | null => {
  if (!e164?.startsWith("+55")) return null;
  return BR_SUBSCRIBER.exec(e164.slice(3))?.[1] ?? null;
};

/**
 * O número discado para `toE164`, já com o código da central na frente.
 *
 * - `international` (padrão): os dígitos do E.164 sem `+`, ou com ele quando `keepPlus` (e não há código).
 * - `national`: o destino brasileiro sem o 55 (DDD + número); 0800/0300 ganham o zero de volta.
 * - `local`: como o nacional, mas sem o DDD quando ele é o mesmo da linha (`lineE164`); a linha sem número
 *   brasileiro conhecido disca tudo no formato nacional.
 *
 * O destino de fora do Brasil vai sempre nos dígitos internacionais, em qualquer formato.
 */
export function dialNumber(toE164: string, options: DialOptions = {}): string {
  const format = options.format ?? "international";
  const prefix = options.prefix?.trim() ?? "";
  const digits = toE164.replace(/^\+/, "");
  if (format === "international" || !toE164.startsWith("+55")) {
    const plain = format === "international" && prefix === "" && options.keepPlus === true ? toE164 : digits;
    return `${prefix}${plain}`;
  }
  const national = digits.slice(2);
  const subscriber = BR_SUBSCRIBER.exec(national);
  if (!subscriber) return `${prefix}${BR_ZERO_SERVICE.test(national) ? `0${national}` : national}`;
  const [, areaCode, number] = subscriber;
  const local = format === "local" && areaCode === areaCodeOf(options.lineE164);
  return `${prefix}${local ? number : national}`;
}

/** As colunas de `trunks` que decidem a discagem; o `t` é o alias da tabela na consulta. */
export const LINE_DIALING_COLUMNS = `t.dial_prefix, t.number_format,
  coalesce(t.caller_id_e164, (select p.e164 from phone_numbers p where p.trunk_id = t.id order by p.e164 limit 1)) as line_e164`;

export interface LineDialingRow {
  dial_prefix: string | null;
  number_format: NumberFormat;
  line_e164: string | null;
}

/** As opções de discagem de uma linha lida com `LINE_DIALING_COLUMNS`. */
export const lineDialing = (row: LineDialingRow): DialOptions => ({ prefix: row.dial_prefix, format: row.number_format, lineE164: row.line_e164 });

/** As opções de discagem da linha `trunkId`; a linha que sumiu disca como sempre (internacional, sem código). */
export async function loadLineDialing(q: OrgQuery, trunkId: string): Promise<DialOptions> {
  const row = await q.one<LineDialingRow>(`select ${LINE_DIALING_COLUMNS} from trunks t where t.id = $1`, [trunkId]);
  return row ? lineDialing(row) : {};
}
