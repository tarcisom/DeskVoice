import { createServiceOrganization } from "@deskvoice/core";
import { z } from "zod";
import { Reply } from "../../../../../server/context";
import { handleService } from "../../../../../server/service-auth";

const body = z.strictObject({
  name: z.string().trim().min(1).max(200),
  crmUrl: z.url({ protocol: /^https?$/ }),
  crmToken: z.string().trim().min(10).max(4096),
});

/** O serviço integrado (o Atendimento Único) cria uma organização já ligada ao CRM dele. 201 `{ organizationId }`. */
export const POST = handleService({ support: false, body }, async ({ body, deps }) => {
  const created = await createServiceOrganization(deps.db, body, deps.secretKey, deps.clock.now());
  return new Reply(created, {}, 201);
});
