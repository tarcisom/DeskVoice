import { serviceVoiceCapabilities } from "@deskvoice/core";
import { ApiError } from "../../../../../../../../server/context";
import { handleService } from "../../../../../../../../server/service-auth";

/** Contrato §5.1 (Etapas 3 e 4): o que a organização oferece de voz ao AU. A fundadora responde como inexistente. */
export const GET = handleService({ support: false }, async ({ deps, id }) => {
  const capabilities = await serviceVoiceCapabilities(deps.db, id);
  if (!capabilities) throw new ApiError(404, "organization_not_found", "The organization does not exist.");
  return capabilities;
});
