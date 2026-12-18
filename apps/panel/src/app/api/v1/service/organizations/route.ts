import { createServiceOrganization } from "@deskvoice/core";
import { z } from "zod";
import { Reply } from "../../../../../server/context";
import { handleService } from "../../../../../server/service-auth";

const body = z.strictObject({
  name: z.string().trim().min(1).max(200),
  crmUrl: z.url({ protocol: /^https?$/ }),
  crmToken: z.string().trim().min(10).max(4096),
  externalId: z
    .string()
    .min(1)
    .max(200)
    .refine((value) => !value.includes("\u0000"))
    .optional(),
});

/**
 * O serviço integrado (o Atendimento Único) cria uma organização já ligada ao CRM dele: 201
 * `{ organizationId }`. Com `externalId`, repetir o pedido (a resposta se perdeu) devolve a mesma
 * organização com 200 `{ organizationId }` e o conector regravado com o token novo; em exclusão, 409
 * `organization_deleting`.
 */
export const POST = handleService({ support: false, body }, async ({ body, deps }) => {
  const { organizationId, created } = await createServiceOrganization(deps.db, body, deps.secretKey, deps.clock.now());
  return new Reply({ organizationId }, {}, created ? 201 : 200);
});
