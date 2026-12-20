import { FOUNDING_ORGANIZATION_KEY } from "./installation";
import type { Db } from "./types";
import { withOrg, withSystem } from "./with-org";

export interface ServiceVoiceCapabilities {
  line: boolean;
  outbound: boolean;
  agents: Array<{ id: string; name: string }>;
}

/**
 * A organização está ao alcance das rotas de voz do serviço: existe e não é a fundadora (a operadora da
 * instalação, fora do alcance do serviço como em `whatsapp-adoption.ts` e `service-organizations.ts`).
 * As rotas que agem (claim, hangup, saída, estado) conferem isto antes de falar com o processo de voz.
 */
export async function serviceVoiceReachable(db: Db, organizationId: string): Promise<boolean> {
  const founding = await withSystem(db, async (q) => (await q.one("select 1 from installation_settings where key = $1 and value #>> '{}' = $2", [FOUNDING_ORGANIZATION_KEY, organizationId])) !== null);
  if (founding) return false;
  return withOrg(db, organizationId, async (q) => (await q.one("select 1 from organizations where id = $1", [organizationId])) !== null);
}

/**
 * O que a organização oferece de voz para o AU (contrato §5.1 `capabilities`, Etapas 3 e 4). `line` diz
 * que há um tronco com número (desvio 9: não olha o registro do tronco, que é papel da saúde).
 * `outbound` diz que a política de saída está ligada (F7: desligada de fábrica). `agents` são os agentes
 * ligados, para a saída da IA. A fundadora fica fora do alcance do serviço, como em
 * `whatsapp-adoption.ts`, e responde como inexistente (`null`).
 */
export async function serviceVoiceCapabilities(db: Db, organizationId: string): Promise<ServiceVoiceCapabilities | null> {
  if (!(await serviceVoiceReachable(db, organizationId))) return null;
  return withOrg(db, organizationId, async (q) => {
    const line = (await q.one("select 1 from trunks t where exists (select 1 from phone_numbers p where p.trunk_id = t.id) limit 1")) !== null;
    const policy = await q.one<{ enabled: boolean }>("select enabled from outbound_policy");
    const agents = await q.many<{ id: string; name: string }>("select id, name from agents where enabled order by name, id");
    return { line, outbound: policy?.enabled === true, agents };
  });
}
