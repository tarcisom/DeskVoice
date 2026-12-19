import { reactivateServiceOrganization, suspendServiceOrganization } from "@deskvoice/core";
import { z } from "zod";
import { ApiError, notFound } from "../../../../../../../server/context";
import { handleService } from "../../../../../../../server/service-auth";

/** O serviço integrado desliga a organização: `{ status: "suspended" | "already_suspended" }`. A fundadora responde 404. */
export const POST = handleService({ support: false }, async ({ deps, id }) => {
  const status = await suspendServiceOrganization(deps.db, id, deps.clock.now());
  if (status === "not_found") throw notFound();
  return { status };
});

const reactivation = z.strictObject({ crmToken: z.string().trim().min(10).max(4096) });

/**
 * O serviço integrado religa a organização e manda o token novo do CRM (o antigo ele revogou ao
 * desligar): `{ status: "active" }`. Em exclusão: 409 `organization_deleting`. A fundadora responde 404.
 */
export const DELETE = handleService({ support: false, body: reactivation }, async ({ body, deps, id }) => {
  const status = await reactivateServiceOrganization(deps.db, id, deps.clock.now(), { crmToken: body.crmToken, secretKey: deps.secretKey });
  if (status === "not_found") throw notFound();
  if (status === "deleting") throw new ApiError(409, "organization_deleting", "The organization is being deleted.");
  return { status };
});
