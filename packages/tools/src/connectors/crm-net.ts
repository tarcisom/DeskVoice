import type { SafeFetchOptions } from "../net/safe-fetch";

/**
 * A rede de um pedido ao CRM do conector. Com a central na mesma máquina do Atendimento Único, o domínio público
 * (`PUBLIC_URL`) resolve, dentro da rede do Compose, para o IP interno do proxy da própria instalação, e a guarda da
 * `safeFetch` recusava todo pedido ao AU. Só quando o CRM é essa mesma origem ela é liberada; qualquer outro endereço
 * interno continua recusado. A `PUBLIC_URL` vem do instalador, nunca de quem usa o painel.
 */
export function crmNet<T extends SafeFetchOptions>(crmUrl: string, net: T, publicUrl: string | undefined = process.env.PUBLIC_URL): T & { trustedOrigin?: string } {
  if (!publicUrl || !URL.canParse(publicUrl) || !URL.canParse(crmUrl)) return net;
  const origin = new URL(publicUrl).origin;
  return new URL(crmUrl).origin === origin ? { ...net, trustedOrigin: origin } : net;
}
