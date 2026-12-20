import { adoptWhatsAppSession, readWhatsAppAdoption, releaseWhatsAppSession } from "@deskvoice/core";
import { z } from "zod";
import { handleService } from "../../../../../../../server/service-auth";

/**
 * A sessão do WaCalls que o serviço integrado (o Atendimento Único) pareou e que a organização adota
 * pelo nome: o motor passa a atender as ligações dela. Contrato C1 de
 * `docs/plans/2026-12-20-whatsapp-adotado.md`. A organização inexistente (ou a fundadora) responde 404
 * `organization_unavailable`; a suspensa e a em exclusão respondem ao GET e ao DELETE, para o serviço
 * conferir que soltou.
 */
const unavailable = (): Error => new Error("organization_unavailable");

export const GET = handleService({ support: false }, async ({ deps, id }) => {
  const adoption = await readWhatsAppAdoption(deps.db, id);
  if (!adoption) throw unavailable();
  return { ...adoption, adoptedAt: adoption.adoptedAt?.toISOString() ?? null };
});

const adoption = z.strictObject({ sessionName: z.string().max(200) });

/** Adota (idempotente; outro nome troca o nome): `{ status: "adopted", sessionName, agentReady: true }`. */
export const PUT = handleService({ support: false, body: adoption }, ({ body, deps, id }) => adoptWhatsAppSession(deps.db, id, body.sessionName, deps.clock.now()));

/** Solta: `{ status: "released" | "not_adopted" }`, também para a organização suspensa ou em exclusão. */
export const DELETE = handleService({ support: false }, async ({ deps, id }) => {
  const status = await releaseWhatsAppSession(deps.db, id);
  if (status === "not_found") throw unavailable();
  return { status };
});
