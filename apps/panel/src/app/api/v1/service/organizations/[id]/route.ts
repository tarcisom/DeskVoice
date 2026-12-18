import { requestServiceOrganizationDeletion } from "@deskvoice/core";
import { Reply, notFound } from "../../../../../../server/context";
import { handleService } from "../../../../../../server/service-auth";

/**
 * O serviço integrado pede a exclusão da organização (já suspensa): 202 `{ status: "deleting" }`, e a
 * rotina termina o trabalho. Ativa: 409 `organization_not_suspended`; com atualização em curso: 409
 * `update_request_open` (o serviço tenta de novo depois). A fundadora responde 404, como a que não existe.
 */
export const DELETE = handleService({ support: false }, async ({ deps, id }) => {
  const status = await requestServiceOrganizationDeletion(deps.db, id, deps.clock.now());
  if (status === "not_found") throw notFound();
  return new Reply({ status }, {}, 202);
});
