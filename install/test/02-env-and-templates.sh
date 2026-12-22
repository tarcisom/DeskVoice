#!/usr/bin/env bash
# Geração dos três arquivos de ambiente e renderização dos modelos do Asterisk.
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
source "$KIT/_common.sh"; set +e; trap - ERR
D="$DESKVOICE_DEPLOY_DIR"

write_env_files "https://voz.exemplo.com.br" 203.0.113.10 voz.exemplo.com.br 10000 10200
keys() { sed 's/=.*//' "$1" | sort | tr '\n' ' '; }
equal "campos do .env (a versão é gravada pelo instalador; o endereço das imagens mora em images.env)" "PANEL_DOMAIN POSTGRES_PASSWORD RTP_END RTP_START UPDATE_AGENT_TOKEN WACALLS_ADMIN_PASSWORD WACALLS_ADMIN_USER WACALLS_API_TOKEN WAHA_API_KEY WAHA_API_KEY_SHA512 " "$(keys "$D/.env")"
equal "campos do app.env" "ARI_PASSWORD ARI_USERNAME DATABASE_URL DESKVOICE_SECRET_KEY INTERNAL_TOKEN PUBLIC_IP PUBLIC_URL SERVICE_TOKEN SYSTEM_DATABASE_URL " "$(keys "$D/app.env")"
equal "campos do migrate.env" "APP_DB_PASSWORD MIGRATION_DATABASE_URL SYSTEM_DATABASE_URL SYSTEM_DB_PASSWORD " "$(keys "$D/migrate.env")"
for f in .env app.env migrate.env; do equal "permissão 600 em $f" 600 "$(mode_of "$D/$f")"; done

owner_pw="$(env_get "$D/.env" POSTGRES_PASSWORD)"; app_pw="$(env_get "$D/migrate.env" APP_DB_PASSWORD)"; sys_pw="$(env_get "$D/migrate.env" SYSTEM_DB_PASSWORD)"
check "senha do dono tem tamanho de segredo" test "${#owner_pw}" -ge 32
lacks "app.env não tem a senha do dono do banco" "$(cat "$D/app.env")" "$owner_pw"
lacks "app.env não tem a URL de migration" "$(cat "$D/app.env")" "MIGRATION_DATABASE_URL"
lacks ".env não tem a chave de segredos" "$(cat "$D/.env")" "DESKVOICE_SECRET_KEY"
equal "DATABASE_URL usa o papel da aplicação" "postgres://deskvoice_app:${app_pw}@postgres:5432/deskvoice" "$(env_get "$D/app.env" DATABASE_URL)"
equal "SYSTEM_DATABASE_URL usa o papel de sistema" "postgres://deskvoice_system:${sys_pw}@postgres:5432/deskvoice" "$(env_get "$D/app.env" SYSTEM_DATABASE_URL)"
equal "SYSTEM_DATABASE_URL igual nos dois arquivos" "$(env_get "$D/app.env" SYSTEM_DATABASE_URL)" "$(env_get "$D/migrate.env" SYSTEM_DATABASE_URL)"
equal "MIGRATION_DATABASE_URL usa o dono" "postgres://deskvoice:${owner_pw}@postgres:5432/deskvoice" "$(env_get "$D/migrate.env" MIGRATION_DATABASE_URL)"
equal "chave de segredos tem 32 bytes em base64" 32 "$(env_get "$D/app.env" DESKVOICE_SECRET_KEY | base64 -d 2>/dev/null | wc -c | tr -d ' ')"
check "três senhas de banco diferentes entre si" test "$owner_pw" != "$app_pw" -a "$app_pw" != "$sys_pw"

# Segunda execução, com respostas diferentes: segredo nenhum muda; configuração muda.
before="$(grep -hE '^(POSTGRES_PASSWORD|APP_DB_PASSWORD|SYSTEM_DB_PASSWORD|DESKVOICE_SECRET_KEY|INTERNAL_TOKEN|ARI_PASSWORD)=' "$D/.env" "$D/app.env" "$D/migrate.env")"
env_set "$D/.env" COMPOSE_PROFILES caddy
write_env_files "http://198.51.100.7" 198.51.100.7 ":80" 20000 20200
after="$(grep -hE '^(POSTGRES_PASSWORD|APP_DB_PASSWORD|SYSTEM_DB_PASSWORD|DESKVOICE_SECRET_KEY|INTERNAL_TOKEN|ARI_PASSWORD)=' "$D/.env" "$D/app.env" "$D/migrate.env")"
equal "segunda execução não troca nenhum segredo" "$before" "$after"
equal "segunda execução mantém seis segredos" 6 "$(printf '%s\n' "$after" | wc -l | tr -d ' ')"
equal "segunda execução atualiza o IP" 198.51.100.7 "$(env_get "$D/app.env" PUBLIC_IP)"
equal "segunda execução atualiza a faixa" 20000 "$(env_get "$D/.env" RTP_START)"
lacks "COMPOSE_PROFILES de instalação antiga é removido" "$(cat "$D/.env")" "COMPOSE_PROFILES"
equal "nenhuma chave duplicada" "" "$(cat "$D/.env" "$D/app.env" | sed 's/=.*//' | sort | uniq -d)"
for f in .env app.env migrate.env; do equal "permissão 600 mantida em $f" 600 "$(mode_of "$D/$f")"; done

env_set "$D/x.env" K 'a\b&c|d$e "f"'
equal "env_set preserva caracteres especiais" 'a\b&c|d$e "f"' "$(env_get "$D/x.env" K)"

# Modelos do Asterisk
render_asterisk_config
G="$D/asterisk/generated"
contains "ari.conf recebe a senha da ARI" "$(cat "$G/ari.conf")" "password = $(env_get "$D/app.env" ARI_PASSWORD)"
equal "pasta com a senha da ARI fechada para outros usuários" 700 "$(mode_of "$G")"

# Servidor endurecido (umask 077): o repositório baixado e tudo o que o instalador escreve nascem
# legíveis só pelo dono. O Asterisk roda com outro usuário dentro do contêiner, então todo arquivo
# que ele monta precisa sair legível, qualquer que seja o umask. Achado na primeira instalação
# real: o plano de discagem e a ARI não carregaram e a checagem dizia "ok".
( umask 077
  chmod 600 "$D/asterisk/extensions.conf" "$D/asterisk/http.conf" "$D/asterisk/modules.conf" "$D/asterisk/logger.conf" "$D/asterisk/manager.conf.tmpl"
  rm -rf "$G"
  source "$KIT/_common.sh"; render_asterisk_config )
for f in extensions.conf http.conf ari.conf rtp.conf pjsip.conf modules.conf logger.conf manager.conf; do
  check "umask 077: $f existe na pasta montada" test -s "$G/$f"
  equal "umask 077: $f legível pelo Asterisk" 644 "$(mode_of "$G/$f")"
done
equal "umask 077: a pasta continua fechada para outros usuários da VPS" 700 "$(mode_of "$G")"
contains "o plano de discagem montado é o do repositório" "$(cat "$G/extensions.conf")" "Stasis(deskvoice,inbound)"
# A lista de módulos do Asterisk sai do kit, não da imagem: sem ela, o res_pjsip_nat ficava sem vaga
# no teto de módulos do pjproject, e force_rport e rewrite_contact das linhas não valiam.
check "o modules.conf montado é o do repositório" cmp -s "$REPO/deploy/asterisk/modules.conf" "$G/modules.conf"
contains "o compose monta o modules.conf gerado" "$(grep -E '^\s+- \./asterisk/' "$D/docker-compose.yml")" "./asterisk/generated/modules.conf:/etc/asterisk/modules.conf:ro"
for m in res_pjsip_transport_websocket res_pjsip_messaging res_pjsip_history; do
  check "o modules.conf deixa fora o PJSIP sem uso que ocupa vaga no teto: $m" grep -qx "noload = $m.so" "$G/modules.conf"
done
# Presença e caixa postal assinada não ocupam vaga (medido): tirá-los só mudaria mais para quem já
# instalou. Os cinco sem lista ficam até decisão do Arquiteto.
for m in res_pjsip_pidf_body_generator res_pjsip_xpidf_body_generator res_pjsip_dialog_info_body_generator res_pjsip_mwi res_pjsip_mwi_body_generator res_pjsip_exten_state res_pjsip_publish_asterisk res_pjsip_phoneprov_provider res_pjsip_dlg_options res_pjsip_empty_info res_pjsip_maintenance res_pjsip_rfc3329 res_pjsip_sips_contact; do
  refuse "o modules.conf não mexe em $m" grep -Eq "^[[:space:]]*noload[[:space:]]*=>?[[:space:]]*$m\.so" "$G/modules.conf"
done
for m in res_pjsip res_pjsip_pubsub chan_pjsip res_pjsip_session res_pjsip_sdp_rtp res_pjsip_nat res_pjsip_outbound_registration res_pjsip_authenticator_digest res_pjsip_outbound_authenticator_digest res_pjsip_endpoint_identifier_ip res_pjsip_endpoint_identifier_user res_pjsip_endpoint_identifier_anonymous res_pjsip_registrar res_pjsip_acl res_pjsip_caller_id res_pjsip_rfc3326 res_pjsip_dtmf_info res_pjsip_diversion res_pjsip_header_funcs res_pjsip_logger res_pjsip_refer; do
  refuse "o modules.conf nunca deixa fora $m" grep -Eq "^[[:space:]]*noload[[:space:]]*=>?[[:space:]]*$m\.so" "$G/modules.conf"
done
refuse "o modules.conf não exige o res_pjsip_nat (sem ele o Asterisk não subiria)" grep -Eq '^[[:space:]]*require[^=]*=>?[[:space:]]*res_pjsip_nat' "$G/modules.conf"
check "o modules.conf mantém o autoload da imagem" grep -qx 'autoload=yes' "$G/modules.conf"
# O log do Asterisk tem teto: vai só para o console (a saída do contêiner, que o Docker limita), e
# nunca para um arquivo dentro do contêiner, que crescia sem limite (20 GB numa instalação).
check "o logger.conf montado é o do repositório" cmp -s "$REPO/deploy/asterisk/logger.conf" "$G/logger.conf"
contains "o compose monta o logger.conf gerado" "$(grep -E '^\s+- \./asterisk/' "$D/docker-compose.yml")" "./asterisk/generated/logger.conf:/etc/asterisk/logger.conf:ro"
# O console guarda WARNING e ERROR, e não o NOTICE: as linhas NOTICE eram quase todo o volume e, com o
# teto do Compose, encurtavam o histórico para cerca de um dia. Sem o WARNING, ou com o NOTICE de
# volta, reprova.
equal "o logger.conf só escreve no console, com WARNING e ERROR" "console => warning,error" "$(grep -Ev '^[[:space:]]*(;|\[|$)' "$G/logger.conf")"
equal "o logger.conf mudado é recarregado pelo módulo logger, sem reiniciar" logger "$(asterisk_module_of logger.conf)"
# A AMI interna (DESA-544, fatia 2a): o processo de voz lê dela só os eventos de segurança. Mesma
# senha da ARI, um usuário que só lê a classe de segurança, só o FailedACL, e a porta nunca publicada.
contains "o manager.conf recebe a senha da ARI" "$(cat "$G/manager.conf")" "secret = $(env_get "$D/app.env" ARI_PASSWORD)"
equal "o manager.conf tem um usuário só, o deskvoice" "[general] [deskvoice]" "$(grep -E '^\[' "$G/manager.conf" | tr '\n' ' ' | sed 's/ $//')"
equal "o manager.conf: o usuário só lê a classe de segurança, não manda nada, e só o FailedACL passa" "read = security|write =|eventfilter = Event: FailedACL" "$(grep -E '^(read|write|eventfilter)[[:space:]]*=' "$G/manager.conf" | tr '\n' '|' | sed 's/|$//')"
refuse "o manager.conf não liga a AMI por HTTP" grep -Eq '^[[:space:]]*webenabled' "$G/manager.conf"
equal "o manager.conf: a AMI ligada, na 5038, escutando em todas as interfaces do contêiner (a porta não sai dele)" "enabled = yes|port = 5038|bindaddr = 0.0.0.0" "$(grep -E '^(enabled|port|bindaddr)[[:space:]]*=' "$G/manager.conf" | tr '\n' '|' | sed 's/|$//')"
check "o manager.conf não escreve uma linha de log a cada conexão" grep -qx 'displayconnects = no' "$G/manager.conf"
contains "o compose monta o manager.conf gerado" "$(grep -E '^\s+- \./asterisk/' "$D/docker-compose.yml")" "./asterisk/generated/manager.conf:/etc/asterisk/manager.conf:ro"
equal "o manager.conf mudado é recarregado pelo módulo manager, sem reiniciar" manager "$(asterisk_module_of manager.conf)"
# As portas que cada serviço publica (as linhas da lista `ports:` dele), de um Compose.
published_ports() { awk '/^  [a-z-]+:/ { inside = 0 } /^    ports:/ { inside = 1; next } inside && /^    [a-z_]+:/ { inside = 0 } inside && /^ *- / { print }' "$1"; }
check "o compose publica a 5060 do Asterisk (o leitor de portas enxerga a lista)" grep -q '5060:5060/udp' <(published_ports "$REPO/deploy/docker-compose.yml")
check "o compose publica a 5062 do Asterisk (transport-lan, PABX da rede local)" grep -q '5062:5062/udp' <(published_ports "$REPO/deploy/docker-compose.yml")
refuse "o compose nunca publica a 5038 (a AMI)" grep -q 5038 <(published_ports "$REPO/deploy/docker-compose.yml")
lacks "o compose não monta mais arquivo direto do repositório" "$(grep -E '^\s+- \./asterisk/' "$D/docker-compose.yml")" "./asterisk/extensions.conf"
# Sem o modelo do modules.conf, só a volta da atualização segue (a versão anterior pode ser de antes
# dele). Na instalação, e em toda chamada sem --rollback, é repositório incompleto, como os outros.
mv "$D/asterisk/modules.conf" "$D/asterisk/modules.conf.fora"
out="$( ( source "$KIT/_common.sh"; render_asterisk_config ) 2>&1 )"; equal "sem o modelo do modules.conf, a instalação falha" 1 "$?"
contains "... dizendo qual modelo falta" "$out" "Não achei o modelo $D/asterisk/modules.conf"
check "... e não apaga o modules.conf já gerado" test -s "$G/modules.conf"
( source "$KIT/_common.sh"; render_asterisk_config --rollback ) >/dev/null 2>&1; equal "sem o modelo do modules.conf, a volta segue" 0 "$?"
refuse "... e o modules.conf gerado sai (o Compose da versão anterior não o monta)" test -e "$G/modules.conf"
mv "$D/asterisk/modules.conf.fora" "$D/asterisk/modules.conf"
# O mesmo vale para o logger.conf: a versão anterior pode ser de antes dele.
mv "$D/asterisk/logger.conf" "$D/asterisk/logger.conf.fora"
( source "$KIT/_common.sh"; render_asterisk_config ) >/dev/null 2>&1; equal "sem o modelo do logger.conf, a instalação falha" 1 "$?"
# A ida já tinha anotado o logger.conf para recarregar: na volta ele sai da lista, e o resto fica.
printf '%s\n' logger.conf rtp.conf > "$G/.reload-pending"
( source "$KIT/_common.sh"; render_asterisk_config --rollback ) >/dev/null 2>&1; equal "sem o modelo do logger.conf, a volta segue" 0 "$?"
refuse "... e o logger.conf gerado sai (o Compose da versão anterior não o monta)" test -e "$G/logger.conf"
equal "... e sai da lista do que recarregar; o que mais estava nela fica" rtp.conf "$(cat "$G/.reload-pending")"
rm -f "$G/.reload-pending"
check "... e o modules.conf, que tem modelo, continua gerado" test -s "$G/modules.conf"
mv "$D/asterisk/logger.conf.fora" "$D/asterisk/logger.conf"
# O mesmo vale para o manager.conf: a versão anterior pode ser de antes dele.
mv "$D/asterisk/manager.conf.tmpl" "$D/asterisk/manager.conf.tmpl.fora"
( source "$KIT/_common.sh"; render_asterisk_config ) >/dev/null 2>&1; equal "sem o modelo do manager.conf, a instalação falha" 1 "$?"
printf '%s\n' manager.conf rtp.conf > "$G/.reload-pending"
( source "$KIT/_common.sh"; render_asterisk_config --rollback ) >/dev/null 2>&1; equal "sem o modelo do manager.conf, a volta segue" 0 "$?"
refuse "... e o manager.conf gerado sai (o Compose da versão anterior não o monta)" test -e "$G/manager.conf"
equal "... e sai da lista do que recarregar; o que mais estava nela fica" rtp.conf "$(cat "$G/.reload-pending")"
rm -f "$G/.reload-pending"
mv "$D/asterisk/manager.conf.tmpl.fora" "$D/asterisk/manager.conf.tmpl"
( source "$KIT/_common.sh"; render_asterisk_config --rollback ) >/dev/null 2>&1
check "na volta, com o modelo no disco, o manager.conf é gerado" test -s "$G/manager.conf"
mv "$D/asterisk/rtp.conf.tmpl" "$D/asterisk/rtp.conf.tmpl.fora"
( source "$KIT/_common.sh"; render_asterisk_config --rollback ) >/dev/null 2>&1; equal "na volta, os outros modelos continuam obrigatórios" 1 "$?"
mv "$D/asterisk/rtp.conf.tmpl.fora" "$D/asterisk/rtp.conf.tmpl"
( source "$KIT/_common.sh"; render_asterisk_config --rollback ) >/dev/null 2>&1
check "na volta, com o modelo no disco, o modules.conf é gerado" cmp -s "$REPO/deploy/asterisk/modules.conf" "$G/modules.conf"

# ── Entrada única: só o Caddy do DeskVoice publica porta, nos dois modos ──
O="$D/docker-compose.override.yml"
services_with_ports() { awk '/^  [a-z-]+:/ { s = $1 } /^    ports:/ { print s }' "$1" | tr -d ':' | tr '\n' ' '; }
equal "compose base: só o Asterisk publica porta (o Caddy recebe as dele do instalador)" "asterisk " "$(services_with_ports "$REPO/deploy/docker-compose.yml")"
lacks "compose base: o Caddy não é mais opcional" "$(awk '/^  caddy:/ { on = 1; next } on && /^  [a-z-]+:/ { on = 0 } on' "$REPO/deploy/docker-compose.yml")" "profiles:"
equal "compose base: só os serviços opcionais (os dois de WhatsApp e o Laya) ficam num perfil" "waha wacalls laya " "$(awk '/^  [a-z-]+:/ { s = $1 } /^    profiles:/ { print s }' "$REPO/deploy/docker-compose.yml" | tr -d ':' | tr '\n' ' ')"
contains "o Caddy encaminha a voz do navegador" "$(cat "$REPO/deploy/Caddyfile")" "reverse_proxy voice:8091"
contains "o Caddy encaminha o resto ao painel" "$(cat "$REPO/deploy/Caddyfile")" "reverse_proxy panel:3000"
hops() { env_get "$D/app.env" TRUSTED_PROXY_HOPS; }
ports_published() { sed -n 's/^ *- "\(.*\)"$/\1/p' "$O" | tr '\n' ' '; }
setting() { sed -n "s/.*$1: \"\(.*\)\".*/\1/p" "$O"; }

apply_entry caddy voz.exemplo.com.br
equal "80/443 livres, com domínio: publica 80 e 443" "80:80 443:443 " "$(ports_published)"
equal "80/443 livres, com domínio: o Caddy atende o domínio (HTTPS automático)" voz.exemplo.com.br "$(setting CADDY_SITE)"
equal "80/443 livres, com domínio: o Caddy não confia em ninguém de fora" "127.0.0.1/32" "$(setting CADDY_TRUSTED_PROXIES)"
equal "80/443 livres, com domínio: painel conta 1 salto" 1 "$(hops)"
equal "só o Caddy tem porta" "caddy " "$(services_with_ports "$O")"
lacks "painel nunca publica porta" "$(cat "$O")" "3000"
lacks "voz nunca publica porta" "$(cat "$O")" "8091"
equal "publicação: arquivo só do dono" 600 "$(mode_of "$O")"

apply_entry caddy ""
equal "80/443 livres, sem domínio: só HTTP na 80" "80:80 " "$(ports_published)"
equal "80/443 livres, sem domínio: site :80" ":80" "$(setting CADDY_SITE)"
equal "80/443 livres, sem domínio: 1 salto" 1 "$(hops)"

apply_entry external voz.exemplo.com.br 127.0.0.1 3080
equal "atrás do proxy do operador: UMA porta local, só para dentro da máquina" "127.0.0.1:3080:80 " "$(ports_published)"
equal "atrás do proxy do operador: só HTTP (o HTTPS é do proxy do operador)" ":80" "$(setting CADDY_SITE)"
equal "atrás do proxy do operador: o Caddy ouve só vizinho de rede privada" private_ranges "$(setting CADDY_TRUSTED_PROXIES)"
equal "atrás do proxy do operador: painel conta 2 saltos" 2 "$(hops)"
equal "atrás do proxy do operador: só o Caddy tem porta" "caddy " "$(services_with_ports "$O")"

apply_entry external "" 0.0.0.0 3080
equal "sem domínio, aberto pelo IP: uma porta" "0.0.0.0:3080:80 " "$(ports_published)"
equal "sem domínio, aberto pelo IP: Caddy recebe o visitante direto, não confia em cabeçalho" "127.0.0.1/32" "$(setting CADDY_TRUSTED_PROXIES)"
equal "sem domínio, aberto pelo IP: 1 salto" 1 "$(hops)"
apply_entry external "" 127.0.0.1 3080
equal "sem domínio, por túnel: uma porta só para dentro" "127.0.0.1:3080:80 " "$(ports_published)"
equal "sem domínio, por túnel: não confia em cabeçalho (o lado seguro)" "127.0.0.1/32" "$(setting CADDY_TRUSTED_PROXIES)"
equal "sem domínio, por túnel: 1 salto" 1 "$(hops)"
equal "TRUSTED_PROXY_HOPS aparece uma vez só" 1 "$(grep -c '^TRUSTED_PROXY_HOPS=' "$D/app.env")"

# ── Instalação antiga (painel e voz em duas portas) converge sem perguntar nada ──
legacy_two_ports() {  # legacy_two_ports <endereço do painel>
  printf '# Gerado pelo instalador: 80/443 já são de outro proxy nesta máquina.\nservices:\n  panel:\n    ports:\n      - "%s:3080:3000"\n  voice:\n    ports:\n      - "127.0.0.1:3081:8091"\n' "$1" > "$O"
  env_set "$D/app.env" VOICE_WEB_PUBLIC_PORT 3081; env_set "$D/app.env" TRUSTED_PROXY_HOPS 0; env_set "$D/.env" COMPOSE_PROFILES ""
}
legacy_two_ports 127.0.0.1; env_set "$D/.env" PANEL_DOMAIN localhost
equal "formato antigo: lê o endereço e a porta do painel" "127.0.0.1 3080" "$(published_entry)"
converge_entry
equal "antiga, por túnel: o Caddy assume a MESMA porta do painel" "127.0.0.1:3080:80 " "$(ports_published)"
lacks "antiga: a porta de voz 3081 some" "$(cat "$O")" "3081"
equal "antiga: só o Caddy tem porta" "caddy " "$(services_with_ports "$O")"
lacks "antiga: VOICE_WEB_PUBLIC_PORT sai do app.env" "$(cat "$D/app.env")" "VOICE_WEB_PUBLIC_PORT"
lacks "antiga: COMPOSE_PROFILES sai do .env" "$(cat "$D/.env")" "COMPOSE_PROFILES"
equal "antiga, por túnel: 1 salto" 1 "$(hops)"
before_again="$(cat "$O" "$D/app.env" "$D/.env")"; converge_entry
equal "convergir de novo não muda nada" "$before_again" "$(cat "$O" "$D/app.env" "$D/.env")"
legacy_two_ports 0.0.0.0; converge_entry
equal "antiga, aberta pelo IP: continua aberta, na mesma porta" "0.0.0.0:3080:80 " "$(ports_published)"
legacy_two_ports 127.0.0.1; env_set "$D/.env" PANEL_DOMAIN voz.exemplo.com.br; converge_entry
equal "antiga, com domínio e proxy do operador: mesma porta" "127.0.0.1:3080:80 " "$(ports_published)"
equal "antiga, com domínio e proxy do operador: 2 saltos" 2 "$(hops)"
rm "$O"; env_set "$D/.env" COMPOSE_PROFILES caddy; converge_entry
equal "antiga, com o Caddy nas 80/443 (sem arquivo): passa a publicar 80 e 443" "80:80 443:443 " "$(ports_published)"
equal "antiga, com o Caddy nas 80/443: atende o domínio" voz.exemplo.com.br "$(setting CADDY_SITE)"
rm "$O"; env_set "$D/.env" PANEL_DOMAIN ":80"; converge_entry
equal "antiga, Caddy sem domínio: só a 80" "80:80 " "$(ports_published)"
equal "formato atual: published_entry lê a porta do Caddy" "127.0.0.1 3080" "$(apply_entry external "" 127.0.0.1 3080; published_entry)"
contains "rtp.conf recebe o início da faixa" "$(cat "$G/rtp.conf")" "rtpstart=20000"
contains "rtp.conf recebe o fim da faixa" "$(cat "$G/rtp.conf")" "rtpend=20200"
contains "pjsip.conf anuncia o IP público no áudio" "$(cat "$G/pjsip.conf")" "external_media_address=198.51.100.7"
contains "pjsip.conf anuncia o IP público na sinalização" "$(cat "$G/pjsip.conf")" "external_signaling_address=198.51.100.7"
contains "pjsip.conf tolera a ausência do arquivo de troncos" "$(cat "$G/pjsip.conf")" "#tryinclude generated/pjsip_trunks.conf"
# O transport-lan: a linha de um PABX na rede local do servidor, anunciando o IP dessa rede.
lan_block() { awk '/^\[/ { inside = ($0 == "[transport-lan]") } inside' "$G/pjsip.conf"; }
contains "pjsip.conf tem o transport-lan na 5062" "$(lan_block)" "bind=0.0.0.0:5062"
contains "sem LAN_IP gravado (instalação antiga), o transport-lan anuncia o IP público" "$(lan_block)" "external_signaling_address=198.51.100.7"
lacks "o transport-lan não tem local_net (nenhum par SIP mora na rede do Docker)" "$(lan_block)" "local_net"
echo 192.168.67.150 > "$FAKE_DIR/iface_ip"
ensure_lan_ip
equal "ensure_lan_ip grava o IP da placa de rede" 192.168.67.150 "$(env_get "$D/app.env" LAN_IP)"
render_asterisk_config
contains "transport-lan anuncia o LAN_IP no áudio" "$(lan_block)" "external_media_address=192.168.67.150"
contains "transport-lan anuncia o LAN_IP na sinalização" "$(lan_block)" "external_signaling_address=192.168.67.150"
contains "transport-udp segue com o IP público" "$(awk '/^\[/ { inside = ($0 == "[transport-udp]") } inside' "$G/pjsip.conf")" "external_signaling_address=198.51.100.7"
echo 192.168.67.151 > "$FAKE_DIR/iface_ip"
ensure_lan_ip --keep
equal "atualizador (--keep): o LAN_IP gravado fica" 192.168.67.150 "$(env_get "$D/app.env" LAN_IP)"
DESKVOICE_LAN_IP=10.1.2.3 ensure_lan_ip --keep
equal "DESKVOICE_LAN_IP manda, mesmo com --keep" 10.1.2.3 "$(env_get "$D/app.env" LAN_IP)"
refuse "DESKVOICE_LAN_IP inválido para com erro" bash -c "source '$KIT/_common.sh'; DESKVOICE_LAN_IP=10.1.2.300 ensure_lan_ip"
equal "... e não grava nada" 10.1.2.3 "$(env_get "$D/app.env" LAN_IP)"
out="$( ( interface_ip() { echo ""; }; ensure_lan_ip ) 2>&1 )"
equal "sem descobrir o IP da rede local, vale o IP público" 198.51.100.7 "$(env_get "$D/app.env" LAN_IP)"
contains "... e diz como informar" "$out" "DESKVOICE_LAN_IP"
env_unset "$D/app.env" LAN_IP; echo 203.0.113.10 > "$FAKE_DIR/iface_ip"
render_asterisk_config
lacks "nenhum \${...} do instalador sobra" "$(cat "$G"/*.conf | grep -E '\$\{(ARI_PASSWORD|PUBLIC_IP|LAN_IP|RTP_START|RTP_END)\}')" '${'

printf 'x=${EXTEN} y=${PUBLIC_IP} z=${PUBLIC_IP}\n' > "$SANDBOX/t.tmpl"
PUBLIC_IP='1.2.3.4' render_template "$SANDBOX/t.tmpl" "$SANDBOX/t.out"
equal "troca todas as ocorrências e deixa variável do Asterisk intacta" 'x=${EXTEN} y=1.2.3.4 z=1.2.3.4' "$(cat "$SANDBOX/t.out")"
refuse "modelo com variável vazia é recusado" bash -c "source '$KIT/_common.sh'; PUBLIC_IP='' render_template '$SANDBOX/t.tmpl' '$SANDBOX/t2.out'"
refuse "variável vazia não deixa arquivo pela metade" test -e "$SANDBOX/t2.out"
finish
