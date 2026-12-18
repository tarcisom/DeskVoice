import { issueSsoTicket } from "@deskvoice/core";
import { z } from "zod";
import { Reply } from "../../../../../../../server/context";
import { handleService } from "../../../../../../../server/service-auth";

const body = z.strictObject({
  email: z.string().trim().toLowerCase().max(320).pipe(z.email()),
  name: z.string().trim().min(1).max(120),
  role: z.enum(["admin", "operator"]),
});

/**
 * O serviço integrado pede o passe de entrada única de uma pessoa: 201 `{ ticket, expiresAt }`. A
 * organização que não existe, está suspensa, em exclusão ou é a fundadora responde igual, 404
 * `organization_unavailable`: o serviço não distingue uma da outra.
 */
export const POST = handleService({ support: false, body }, async ({ body, deps, id }) => {
  const { ticket, expiresAt } = await issueSsoTicket(deps.db, { organizationId: id, ...body }, deps.clock.now());
  return new Reply({ ticket, expiresAt: expiresAt.toISOString() }, {}, 201);
});
