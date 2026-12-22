#!/usr/bin/env bash
# Checagem de saúde: uma linha por peça, cada uma com estado e detalhe.
# Nunca resume tudo em um "ok": o que importa é saber QUAL peça está fora.
#
#   bash install/healthcheck.sh            relatório para pessoas
#   bash install/healthcheck.sh --json     o mesmo, para máquinas
#   bash install/healthcheck.sh --essential  só as peças sem as quais nada funciona
#
# Estados: ok | aviso (falta configurar, não é defeito) | falha (quebrado).
# Código de saída: 0 = nenhuma falha; 1 = falhou peça essencial (painel, banco, painel → banco,
# login do painel, Asterisk, módulos SIP, worker de voz, controle da telefonia, rotinas); 2 = falhou outra peça (rotinas → fila,
# linha, motor de voz, entrada única, WhatsApp, ligação pelo WhatsApp, firewall, portas, disco). O agente de atualização e o
# log do Asterisk nunca são falha: no máximo, aviso.
source "$(dirname "${BASH_SOURCE[0]}")/_common.sh"

as_json=0; only_essential=0
for arg in "$@"; do
  case "$arg" in
    --json) as_json=1 ;;
    --essential) only_essential=1 ;;
    -h|--help) sed -n '2,12p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) die "Não conheço a opção $arg." "Use --json, --essential ou nenhuma opção." ;;
  esac
done
require_install

# Os módulos PJSIP sem os quais uma ligação não passa, ou uma linha não registra, ou o NAT não vale.
# A linha "Módulos SIP" reprova se um deles falta ou está parado.
SIP_ESSENTIAL_MODULES="res_pjsip chan_pjsip res_pjsip_session res_pjsip_sdp_rtp res_pjsip_nat res_pjsip_outbound_registration res_pjsip_authenticator_digest res_pjsip_outbound_authenticator_digest res_pjsip_endpoint_identifier_ip res_pjsip_endpoint_identifier_user res_pjsip_endpoint_identifier_anonymous res_pjsip_registrar res_pjsip_refer res_pjsip_pubsub"

# A partir deste tamanho a pasta de log do Asterisk vira aviso (ver a linha "Log do Asterisk").
ASTERISK_LOG_WARN_MB=1024

RESULTS=""   # linhas `id|nome|essencial|estado|detalhe`
add() { RESULTS="$RESULTS$1|$2|$3|$4|$(printf '%s' "$5" | tr '\n|' '  ')"$'\n'; }

running() { [ -n "$(dc ps -q --status running "$1" 2>/dev/null)" ]; }
# Pergunta de DENTRO do contêiner: a rota não é publicada sem passar pelo proxy.
# Com prazo: painel que aceita a conexão e não responde não pode travar a checagem.
# Linha que falta numa resposta 200 é aviso, não falha: é um painel de versão anterior à linha
# (a checagem de uma versão rodando contra o painel de outra, numa volta sem git), e não defeito.
probe_js() {
  cat <<JS
fetch('$1',{signal:AbortSignal.timeout(8000)}).then(async r=>{const j=await r.json().catch(()=>null);const d=(j&&j.data)||{};
for(const k of [$2]){const p=d[k]||{};const old=r.ok&&j&&!p.status;console.log(k+'|'+(p.status||(old?'warn':'fail'))+'|'+String(p.detail||(old?'o painel desta versão não informa esta linha':'sem resposta para '+k+' (HTTP '+r.status+')')).replace(/[\\n|]/g,' '))}
}).catch(e=>{console.log('unreachable|fail|'+String(e.message).replace(/[\\n|]/g,' '))})
JS
}
# Pede ao Caddy, de dentro da rede, o painel (sob o caminho base, se houver) e o /voice-ws. Devolve `panel|<HTTP>` e
# `voice|<HTTP>`; em erro de conexão, `erro <motivo>` no lugar do número. O serviço de voz
# responde 426 a quem chega sem WebSocket: é a prova de que o caminho vai até ele.
# Devolve também `agent|<HTTP>|<bytes do corpo>` para a rota do agente de atualização: quem a
# recusa tem de ser o Caddy (404 de corpo vazio). Se o 404 vem com corpo, quem respondeu foi o
# painel: o Caddy está rodando um Caddyfile antigo, sem a regra.
#   entry_probe_js <http|https> <porta> <nome do site>
entry_probe_js() {
  cat <<JS
const m=require('$1');
const hit=(p,size)=>new Promise(done=>{const q=m.request({host:'caddy',port:$2,path:p,servername:'$3',headers:{Host:'$3'},rejectUnauthorized:false,timeout:8000},r=>{let n=0;r.on('data',d=>n+=d.length).on('end',()=>done(r.statusCode+(size?'|'+n:'')))});
q.on('timeout',()=>q.destroy(new Error('sem resposta em 8s')));q.on('error',e=>done('erro '+String(e.code||e.message).replace(/[\\n|]/g,' ')));q.end()});
(async()=>{console.log('panel|'+await hit('$(panel_base)/api/v1/system/health'));console.log('voice|'+await hit('/voice-ws'));console.log('agent|'+await hit('/api/v1/system/agent',1))})();
JS
}
label() { case "$1" in ok) echo ok ;; warn) echo aviso ;; *) echo falha ;; esac; }

# ── Banco ──
if ! running postgres; then
  add database "Banco" 1 falha "o contêiner do Postgres não está rodando. Veja: docker compose -f deploy/docker-compose.yml logs --tail 50 postgres"
elif dc exec -T postgres pg_isready -q -U "$DB_USER" -d "$DB_NAME" >/dev/null 2>&1; then
  add database "Banco" 1 ok "Postgres aceitando conexões"
else
  add database "Banco" 1 falha "o Postgres está rodando mas não aceita conexão (pode estar iniciando ou sem disco)"
fi

# ── Asterisk ──
if ! running asterisk; then
  add asterisk "Asterisk" 1 falha "o contêiner do Asterisk não está rodando. Veja: docker compose -f deploy/docker-compose.yml logs --tail 50 asterisk"
elif uptime="$(dc exec -T asterisk asterisk -rx 'core show uptime' 2>/dev/null | head -n 1)" && [ -n "$uptime" ]; then
  add asterisk "Asterisk" 1 ok "$uptime"
  # ── Módulos SIP: o teto de módulos do pjproject estoura na partida ("Too many modules
  #    registered") e o último módulo PJSIP a registrar fica parado, sem que o Asterisk deixe de
  #    responder. Qual perde a vaga depende da ordem de leitura do diretório de módulos, que muda de
  #    máquina para máquina: na imagem fixada, numa máquina era o res_pjsip_nat (force_rport e
  #    rewrite_contact das linhas sem efeito), noutra pode ser outro. Por isso a linha reprova em
  #    qualquer ordem: um essencial ausente ou parado, QUALQUER módulo PJSIP "Not Running", ou o
  #    estouro no log da partida atual (desde o State.StartedAt: uma partida antiga não conta).
  #    Essencial: o install.sh e a volta da atualização esperam por ela. ──
  sip_list="$(dc exec -T asterisk asterisk -rx 'module show like pjsip' 2>/dev/null || true)"
  # `rodando <módulo>` ou `parado <módulo>`, sem o .so. "Not Running" contém "Running": vem antes.
  sip_state="$(printf '%s\n' "$sip_list" | awk '$1 ~ /\.so$/ { m = $1; sub(/\.so$/, "", m); if (/ Not Running/) print "parado " m; else if (/ Running/) print "rodando " m; else print "outro " m }')"
  sip_running=0; sip_stopped=""; sip_missing=""
  while read -r st m; do
    [ -n "$m" ] || continue
    case "$st" in rodando) sip_running=$((sip_running + 1)) ;; parado) sip_stopped="$sip_stopped $m" ;; esac
  done <<<"$sip_state"
  for m in $SIP_ESSENTIAL_MODULES; do
    case $'\n'"$sip_state"$'\n' in
      *$'\n'"rodando $m"$'\n'*) ;;
      *) case " $sip_stopped " in *" $m "*) ;; *) sip_missing="$sip_missing $m" ;; esac ;;
    esac
  done
  sip_cid="$(dc ps -q asterisk 2>/dev/null | head -n 1 || true)"
  sip_started="$(docker inspect -f '{{.State.StartedAt}}' "$sip_cid" 2>/dev/null || true)"
  sip_overflow=0
  if [ -n "$sip_started" ]; then
    sip_overflow="$(docker logs --since "$sip_started" "$sip_cid" 2>&1 | grep -c 'Too many modules registered' || true)"
  fi
  if [ -z "$sip_stopped$sip_missing" ] && [ "${sip_overflow:-0}" -eq 0 ]; then
    if [ -n "$sip_started" ]; then
      add sip_modules "Módulos SIP" 1 ok "$sip_running módulos PJSIP em execução; nenhum \"Too many modules\" desde a partida"
    else
      add sip_modules "Módulos SIP" 1 ok "$sip_running módulos PJSIP em execução; o log da partida não pôde ser lido"
    fi
  else
    sip_detail=""
    if [ -n "$sip_stopped" ]; then sip_detail="módulos PJSIP parados:${sip_stopped// /, }"; fi
    if [ -n "$sip_missing" ]; then sip_detail="${sip_detail:+$sip_detail; }módulos PJSIP essenciais ausentes:${sip_missing// /, }"; fi
    sip_detail="${sip_detail//:, /: }"
    if [ "${sip_overflow:-0}" -gt 0 ]; then sip_detail="${sip_detail:+$sip_detail; }o log da partida atual tem \"Too many modules registered\" (um módulo PJSIP ficou sem vaga)"; fi
    case " $sip_stopped $sip_missing " in
      *" res_pjsip_nat "*) sip_detail="$sip_detail. force_rport e rewrite_contact não valem, e uma linha atrás de NAT liga e fica muda" ;;
    esac
    add sip_modules "Módulos SIP" 1 falha "$sip_detail. Rode bash install/install.sh; se continuar, procure \"Too many modules\" em: docker compose -f deploy/docker-compose.yml logs asterisk"
  fi
else
  add asterisk "Asterisk" 1 falha "o Asterisk está rodando mas não responde a comandos"
fi

# ── Painel (e, por ele, as ligações painel → banco e rotinas → fila, a linha telefônica e o motor
#    de voz). A rota responde essas linhas sem sessão. ──
panel_lines=""
if running panel; then
  panel_lines="$(dc exec -T panel node -e "$(probe_js "http://127.0.0.1:3000$(panel_base)/api/v1/system/health" "'panel','database','routines','trunk','engine'")" 2>/dev/null || true)"
fi
piece() { printf '%s\n' "$panel_lines" | awk -F'|' -v k="$1" -v f="$2" '$1 == k { print $f; exit }'; }
# Uma linha que quem sabe é o painel. Sem resposta dele, aviso: a linha "Painel" já acusa a falha.
#   from_panel <id> <nome> <essencial: 0|1> <chave na rota de saúde>
from_panel() {
  if [ -n "$(piece "$4" 1)" ]; then add "$1" "$2" "$3" "$(label "$(piece "$4" 2)")" "$(piece "$4" 3)"
  else add "$1" "$2" "$3" aviso "não deu para consultar porque o painel não respondeu; resolva o painel primeiro"; fi
}
if ! running panel; then
  add panel "Painel" 1 falha "o contêiner do painel não está rodando. Veja: docker compose -f deploy/docker-compose.yml logs --tail 50 panel"
elif [ -z "$panel_lines" ] || [ -n "$(piece unreachable 1)" ]; then
  add panel "Painel" 1 falha "o painel está rodando mas não respondeu à checagem (${panel_lines:-sem saída}). Pode estar iniciando: espere 30 segundos e repita"
else
  add panel "Painel" 1 "$(label "$(piece panel 2)")" "$(piece panel 3)"
fi
# O Postgres aceitar conexão (linha "Banco") não prova que o painel entra nele: a senha do papel da
# aplicação, que as migrations redefinem, ou a rede podem estar erradas. Sem isso não há nem login.
from_panel panel_database "Painel → banco" 1 database

# ── Login do painel ──
# A rota de saúde responde "painel ok, banco ok" mesmo quando ninguém consegue entrar: ela lê o
# banco por outro caminho, e uma volta de versão que trocou a coluna que o login lê passou pela
# instalação "com todas as peças essenciais respondendo" (issue #392). Esta sonda faz o pedido de
# login de verdade, de dentro do contêiner, com uma credencial que não existe: o certo é 401, e um
# 5xx é o defeito. Não cria usuário nem guarda senha, e o e-mail é novo a cada execução para não
# gastar o limite de tentativas do login (5 por par e-mail+endereço, 50 por e-mail). Uma tentativa
# só: a checagem não repete.
login_js() {
  cat <<JS
const t=require('crypto').randomUUID();
const b=JSON.stringify({email:'saude-'+t+'@invalid',password:t});
fetch('http://127.0.0.1:3000$(panel_base)/api/v1/auth/login',{method:'POST',headers:{'content-type':'application/json'},body:b,signal:AbortSignal.timeout(8000)})
 .then(r=>console.log('login|'+r.status))
 .catch(e=>console.log('login|0|'+String(e.message)));
JS
}
if ! running panel || [ -z "$panel_lines" ] || [ -n "$(piece unreachable 1)" ]; then
  add login "Login do painel" 1 aviso "não deu para conferir porque o painel não respondeu; resolva o painel primeiro"
else
  login_line="$(dc exec -T panel node -e "$(login_js)" </dev/null 2>/dev/null || true)"
  login_code="$(printf '%s\n' "$login_line" | awk -F'|' '$1 == "login" { print $2; exit }')"
  login_why="$(printf '%s\n' "$login_line" | awk -F'|' '$1 == "login" { print $3; exit }')"
  case "$login_code" in
    401) add login "Login do painel" 1 ok "a rota de login responde e recusa credencial que não existe (HTTP $login_code)" ;;
    # 400 sai da leitura do corpo, antes de qualquer consulta ao banco: não prova o login. Aviso, e
    # não falha, para uma sonda desatualizada não fazer o update.sh voltar uma atualização boa.
    400) add login "Login do painel" 1 aviso "a rota de login recusou o formato do pedido da sonda (HTTP 400) antes de consultar o banco: não deu para conferir o login. Rode de novo depois de atualizar o kit" ;;
    # Limite de tentativas: não é erro de servidor, e também não prova que o login chega ao banco.
    429) add login "Login do painel" 1 aviso "o login está recusando pelos próprios limites de tentativa (HTTP 429): não deu para conferir se ele chega ao banco. Rode de novo em alguns minutos" ;;
    2[0-9][0-9]) add login "Login do painel" 1 falha "o login aceitou uma credencial que não existe (HTTP $login_code): a tela está aberta para quem não devia. Rode bash install/diagnose.sh" ;;
    5[0-9][0-9]) add login "Login do painel" 1 falha "o login do painel responde erro de servidor (HTTP $login_code): ninguém consegue entrar na tela, mesmo com a saúde dizendo que o painel e o banco respondem. Veja: docker compose -f deploy/docker-compose.yml logs --tail 50 panel" ;;
    0) add login "Login do painel" 1 falha "o painel não respondeu à rota de login (${login_why:-sem resposta})" ;;
    "") add login "Login do painel" 1 falha "a sonda do login não devolveu resposta (${login_line:-sem saída})" ;;
    *) add login "Login do painel" 1 falha "a rota de login respondeu HTTP $login_code em vez de recusar a credencial: o login não está confiável. Rode bash install/diagnose.sh" ;;
  esac
fi

# ── Worker de voz e rotinas ──
if ! running voice; then
  add voice "Worker de voz" 1 falha "o contêiner de voz não está rodando; nenhuma ligação é atendida. Veja: docker compose -f deploy/docker-compose.yml logs --tail 50 voice"
elif voice_line="$(dc exec -T voice node -e "fetch('http://127.0.0.1:8090/health',{signal:AbortSignal.timeout(8000)}).then(async r=>{if(!r.ok)process.exit(1);const j=await r.json().catch(()=>({}));const a=j.asterisk||{};console.log('asterisk|'+(a.status||'fail')+'|'+String(a.detail||'sem detalhe').replace(/[\\n|]/g,' '))}).catch(()=>process.exit(1))" 2>/dev/null)"; then
  add voice "Worker de voz" 1 ok "respondendo"
  # O Asterisk responder a comandos não basta: é por esta conexão que a ligação chega ao agente.
  # Sem ela o Asterisk fica de pé e nenhuma chamada é atendida.
  ari_status="$(printf '%s\n' "$voice_line" | awk -F'|' '$1 == "asterisk" { print $2; exit }')"
  ari_detail="$(printf '%s\n' "$voice_line" | awk -F'|' '$1 == "asterisk" { print $3; exit }')"
  if [ "$ari_status" = ok ]; then
    add telephony "Controle da telefonia" 1 ok "o processo de voz está conectado ao Asterisk${ari_detail:+ ($ari_detail)}"
  else
    add telephony "Controle da telefonia" 1 falha "o processo de voz não consegue falar com o Asterisk (${ari_detail:-sem resposta}). Causa mais comum: o Asterisk não leu a configuração. Rode de novo: bash install/install.sh. Se continuar: docker compose -f deploy/docker-compose.yml logs --tail 50 asterisk"
  fi
else
  add voice "Worker de voz" 1 falha "o worker de voz está rodando mas não responde; costuma ser falta de conexão com o Asterisk"
fi
if running routines; then add routines "Rotinas" 1 ok "processo rodando"
else add routines "Rotinas" 1 falha "o contêiner de rotinas não está rodando; resumos e avisos pós-chamada ficam parados"; fi

if [ "$only_essential" = 0 ]; then
  # ── Rotinas → fila: o processo de rotinas escuta a fila no banco, e a fila anda. Não é essencial
  #    (e por isso não provoca a volta da atualização): sem ele as ligações seguem sendo atendidas,
  #    e o que ele faria (resumos, avisos) espera na fila, gravada no banco, até ele voltar. A volta
  #    restauraria o banco do backup, perdendo o que entrou durante a tentativa, para um defeito que
  #    pode ser anterior à atualização: a fila atrasada mede o que esperou, de antes dela também.
  #    O processo de rotinas parado continua sendo falha essencial, na linha "Rotinas". ──
  from_panel routines_queue "Rotinas → fila" 0 routines
  # ── Linha telefônica e motor de voz: quem sabe é o painel ──
  from_panel trunk "Linha telefônica" 0 trunk
  from_panel engine "Motor de voz" 0 engine

  # ── Entrada única: painel e voz do navegador pelo mesmo endereço ──
  # Pergunta de dentro da rede, ao Caddy, pelos dois caminhos. É a ligação que faltava:
  # "o painel abre e a voz não conecta" tem que aparecer aqui, não na tela de quem ligou.
  entry_at="$(entry_target)"; entry_lines=""
  entry_ports="$(sed -n 's/^ *- "\(.*\)"$/\1/p' "$PROXY_OVERRIDE" 2>/dev/null | tr '\n' ' ' || true)"
  if [ -f "$PROXY_OVERRIDE" ] && grep -q ':3000"' "$PROXY_OVERRIDE"; then
    add entry "Entrada única" 0 falha "esta instalação ainda publica painel e voz em duas portas (formato antigo): \"Falar com o agente\" não conecta. Rode: bash install/install.sh (mantém a mesma porta do painel)"
  elif [ -z "$entry_at" ] || [ -z "$entry_ports" ]; then
    add entry "Entrada única" 0 falha "o Caddy do DeskVoice não tem porta publicada: o painel não abre de fora. Rode: bash install/install.sh"
  elif ! running caddy; then
    add entry "Entrada única" 0 falha "o Caddy do DeskVoice não está rodando: o painel não abre de fora. Veja: docker compose -f deploy/docker-compose.yml logs --tail 50 caddy"
  elif ! running panel; then
    add entry "Entrada única" 0 aviso "não deu para conferir porque o painel não está rodando; resolva o painel primeiro"
  else
    entry_scheme="${entry_at%% *}"; entry_site="${entry_at##* }"
    # shellcheck disable=SC2086  # entry_target devolve três palavras, de propósito
    entry_lines="$(dc exec -T panel node -e "$(entry_probe_js $entry_at)" 2>/dev/null || true)"
    entry_panel="$(printf '%s\n' "$entry_lines" | awk -F'|' '$1 == "panel" { print $2; exit }')"
    entry_voice="$(printf '%s\n' "$entry_lines" | awk -F'|' '$1 == "voice" { print $2; exit }')"
    case "$entry_panel" in
      200)
        case "$entry_voice" in
          426|400) add entry "Entrada única" 0 ok "painel e voz do navegador respondem pelo mesmo endereço (publicado em: ${entry_ports% })" ;;
          502|503|504) add entry "Entrada única" 0 falha "o painel responde, mas /voice-ws não chega ao serviço de voz (HTTP $entry_voice): \"Falar com o agente\" não conecta. Veja: docker compose -f deploy/docker-compose.yml logs --tail 50 voice" ;;
          [1-5][0-9][0-9]) add entry "Entrada única" 0 falha "o painel responde, mas /voice-ws não foi entregue ao serviço de voz (veio HTTP $entry_voice em vez de um pedido de WebSocket): \"Falar com o agente\" não conecta. Rode: bash install/install.sh" ;;
          *) add entry "Entrada única" 0 falha "o painel responde, mas /voice-ws não respondeu (${entry_voice:-sem saída}): \"Falar com o agente\" não conecta" ;;
        esac ;;
      [1-4][0-9][0-9]) add entry "Entrada única" 0 falha "o Caddy do DeskVoice respondeu, mas não entregou o pedido ao painel (HTTP $entry_panel em vez de 200): o endereço configurado no Caddy não é o que está sendo usado. Rode: bash install/install.sh" ;;
      5[0-9][0-9]) add entry "Entrada única" 0 falha "o Caddy do DeskVoice não alcança o painel (HTTP $entry_panel). Veja: docker compose -f deploy/docker-compose.yml logs --tail 50 caddy" ;;
      *)
        if [ "$entry_scheme" = https ]; then add entry "Entrada única" 0 falha "o Caddy não respondeu em HTTPS para $entry_site (${entry_panel:-sem saída}). Causa mais comum: o certificado ainda não saiu porque o domínio não aponta para esta VPS. Veja: docker compose -f deploy/docker-compose.yml logs --tail 50 caddy"
        else add entry "Entrada única" 0 falha "o Caddy do DeskVoice não respondeu (${entry_panel:-sem saída}). Veja: docker compose -f deploy/docker-compose.yml logs --tail 50 caddy"; fi ;;
    esac
  fi

  # ── Rede do proxy: a ligação declarada sobrevive ao recreate; a manual, não ──
  # Instalação anterior à 0.11.0 ligava o Caddy à rede do outro sistema com `docker network connect`.
  # Essa ligação não fica em arquivo nenhum: o contêiner recriado (atualização, volta, restauração ou
  # reinício da máquina) nasce fora da rede, e o domínio do painel passa a responder 502 sem que nada
  # aqui dentro pareça errado. Aviso, não falha: o produto funciona; o que se perde é a publicação.
  # Só a rede existir não prova a ligação à mão: o guia também documenta o proxy do CRM entrando na
  # deskvoice_internal, e ali a _caddy-sites existe sem precisar ser gravada. Por isso o aviso diz o
  # que viu e traz a consequência como condição.
  proxy_declared="$(proxy_network)"
  proxy_missing="$(missing_proxy_network)"
  proxy_found="$(redes_de_proxy | tr '\n' ' ' | sed 's/ *$//')"
  if [ -n "$proxy_missing" ]; then
    add proxy "Rede do proxy" 0 aviso "a rede gravada $proxy_missing não existe mais nesta máquina: com ela faltando, o próximo início do DeskVoice não sobe serviço nenhum. Suba o outro sistema, que recria a rede, ou deixe de usá-la: DESKVOICE_PROXY_NETWORK=off bash install/install.sh"
  elif [ -n "$proxy_declared" ]; then
    add proxy "Rede do proxy" 0 ok "o Caddy entra em $proxy_declared pelo nome deskvoice; a ligação sobrevive a atualização, volta e reinício"
  elif [ -z "$proxy_found" ]; then
    add proxy "Rede do proxy" 0 ok "esta instalação não usa o proxy de outro sistema (é o padrão)"
  elif [ "$(printf '%s\n' "$proxy_found" | wc -w)" -eq 1 ]; then
    add proxy "Rede do proxy" 0 aviso "existe a rede $proxy_found nesta máquina e ela não está gravada. Se o painel é publicado pelo proxy dessa rede, a ligação foi feita à mão e se perde quando o Caddy for recriado, e o domínio passa a responder 502. Para gravá-la: DESKVOICE_PROXY_NETWORK=$proxy_found bash install/install.sh"
  else
    add proxy "Rede do proxy" 0 aviso "existem redes de proxy nesta máquina ($proxy_found) e nenhuma está gravada. Se o painel é publicado pelo proxy de uma delas, grave essa: DESKVOICE_PROXY_NETWORK=<rede> bash install/install.sh"
  fi

  # ── WhatsApp por QR Code: o serviço, que só existe na instalação que o pediu pela tela ──
  # "Não instalado" é o estado normal, nunca falha. Instalado, é perguntado a partir do painel,
  # que é quem fala com ele; qualquer resposta HTTP abaixo de 500 conta. Se há um número conectado,
  # só a tela diz.
  if ! whatsapp_enabled; then
    add whatsapp "WhatsApp" 0 ok "serviço não instalado nesta máquina (é o padrão). Para conectar um número, instale-o pela tela: Configurações → WhatsApp"
  elif ! running waha; then
    add whatsapp "WhatsApp" 0 falha "o serviço de WhatsApp (WAHA) foi instalado pela tela e o contêiner não está rodando: avisos e mensagens por WhatsApp não saem. Veja: docker compose -f deploy/docker-compose.yml --profile whatsapp logs --tail 50 waha"
  elif [ -z "$(env_get "$ENV_FILE" WAHA_API_KEY)" ]; then
    add whatsapp "WhatsApp" 0 falha "o serviço de WhatsApp está rodando, mas esta instalação não tem a chave dele: o painel não consegue conectar um número. Rode: bash install/update.sh"
  elif ! running panel; then
    add whatsapp "WhatsApp" 0 aviso "não deu para conferir porque o painel não está rodando; resolva o painel primeiro"
  elif dc exec -T panel node -e "fetch('http://waha:3000/ping',{signal:AbortSignal.timeout(8000)}).then(r=>process.exit(r.status<500?0:1)).catch(()=>process.exit(1))" >/dev/null 2>&1; then
    add whatsapp "WhatsApp" 0 ok "serviço instalado e respondendo. Se há um número conectado, e qual, aparece em Configurações → WhatsApp"
  else
    add whatsapp "WhatsApp" 0 falha "o serviço de WhatsApp (WAHA) está rodando, mas não responde ao painel. Veja: docker compose -f deploy/docker-compose.yml --profile whatsapp logs --tail 50 waha"
  fi

  # ── Ligação pelo WhatsApp (WaCalls): o mesmo molde ──
  # Perguntado a partir do processo de voz, que é o único que fala com ele. `/healthz` é a rota sem
  # token do WaCalls. Se há um número conectado, e qual, só a tela diz.
  if ! whatsapp_calls_enabled; then
    add whatsapp_calls "Ligação pelo WhatsApp" 0 ok "serviço não instalado nesta máquina (é o padrão). Para conectar um número, instale-o pela tela: Configurações → WhatsApp"
  elif ! running wacalls; then
    add whatsapp_calls "Ligação pelo WhatsApp" 0 falha "o serviço de ligação pelo WhatsApp (WaCalls) foi instalado pela tela e o contêiner não está rodando. Veja: docker compose -f deploy/docker-compose.yml --profile whatsapp-calls logs --tail 50 wacalls"
  elif [ -z "$(env_get "$ENV_FILE" WACALLS_API_TOKEN)" ]; then
    add whatsapp_calls "Ligação pelo WhatsApp" 0 falha "o serviço de ligação pelo WhatsApp está rodando, mas esta instalação não tem a chave dele: o processo de voz não consegue falar com ele. Rode: bash install/update.sh"
  elif ! running voice; then
    add whatsapp_calls "Ligação pelo WhatsApp" 0 aviso "não deu para conferir porque o processo de voz não está rodando; resolva a voz primeiro"
  elif dc exec -T voice node -e "fetch('http://wacalls:8080/healthz',{signal:AbortSignal.timeout(8000)}).then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))" >/dev/null 2>&1; then
    add whatsapp_calls "Ligação pelo WhatsApp" 0 ok "serviço instalado e respondendo. Se há um número conectado, e qual, aparece em Configurações → WhatsApp"
  else
    add whatsapp_calls "Ligação pelo WhatsApp" 0 falha "o serviço de ligação pelo WhatsApp (WaCalls) está rodando, mas não responde ao processo de voz. Veja: docker compose -f deploy/docker-compose.yml --profile whatsapp-calls logs --tail 50 wacalls"
  fi

  # ── Portas UDP na máquina ──
  rtp_start="$(env_get "$ENV_FILE" RTP_START)"; rtp_end="$(env_get "$ENV_FILE" RTP_END)"
  conf_start="$(sed -n 's/^rtpstart=//p' "$GENERATED_DIR/rtp.conf" 2>/dev/null || true)"
  conf_end="$(sed -n 's/^rtpend=//p' "$GENERATED_DIR/rtp.conf" 2>/dev/null || true)"
  if [ "$rtp_start" != "$conf_start" ] || [ "$rtp_end" != "$conf_end" ]; then
    add udp "Portas UDP locais" 0 falha "a faixa de áudio publicada ($rtp_start-$rtp_end) é diferente da que o Asterisk usa (${conf_start:-?}-${conf_end:-?}): a ligação conecta e fica muda. Rode bash install/install.sh para regerar"
  elif ! have ss; then
    add udp "Portas UDP locais" 0 aviso "não consegui conferir (comando ss ausente nesta máquina)"
  elif udp_ports_in_use | grep -qx 5060; then
    # A 5062/udp é a do PABX na rede local (transport-lan): só ela é dita, e só quando está aberta;
    # a instalação sem PABX na rede não depende dela.
    lan_port=""; if udp_ports_in_use | grep -qx 5062; then lan_port=" (e 5062/udp, do PABX da rede local)"; fi
    add udp "Portas UDP locais" 0 ok "5060/udp aberta nesta máquina$lan_port, áudio em $rtp_start-$rtp_end/udp. Isto não prova que o provedor deixa passar: a prova é uma ligação"
  else
    add udp "Portas UDP locais" 0 falha "a porta 5060/udp não está aberta nesta máquina: a operadora não consegue entregar ligação"
  fi

  # ── Agente de atualização: é ele que deixa o painel oferecer "atualizar" ──
  # Nunca é falha: sem ele a instalação funciona inteira, e a atualização continua pelo terminal.
  agent_sched=""
  case "$(agent_scheduler)" in
    systemd) if [ -f "$SYSTEMD_DIR/$AGENT_UNIT.timer" ] && systemctl is-enabled --quiet "$AGENT_UNIT.timer" 2>/dev/null; then agent_sched="timer do systemd"; fi ;;
    cron) if [ -f "$CRON_DIR/$AGENT_UNIT" ]; then agent_sched="cron"; fi ;;
  esac
  agent_last="$(cat "$AGENT_STATE_DIR/last-ok" 2>/dev/null || true)"
  # Pela entrada, a rota do agente tem de ser recusada pelo Caddy: 404 sem corpo.
  agent_route="$(printf '%s\n' "$entry_lines" | awk -F'|' '$1 == "agent" { print $2 "|" $3; exit }')"
  case "$agent_route" in
    ""|"404|0"|erro*) agent_layer="" ;;   # sem resposta da entrada não há o que dizer aqui: a linha "Entrada única" já acusa
    "404|"*) agent_layer="pela entrada, quem recusa a rota do agente é o PAINEL, e não o Caddy: o Caddy está rodando um Caddyfile antigo, de antes da atualização (o arquivo só é relido ao reiniciar). Reinicie o Caddy: docker restart deskvoice-caddy-1" ;;
    *) agent_layer="pela entrada, a rota do agente respondeu HTTP ${agent_route%%|*} em vez de \"não existe\" (404): o Caddy não está aplicando a regra que a esconde da internet. Reinicie o Caddy: docker restart deskvoice-caddy-1  — e, se continuar, rode bash install/diagnose.sh" ;;
  esac
  if [ -n "$agent_layer" ]; then
    add agent "Agente de atualização" 0 aviso "$agent_layer"
  elif [ -z "$agent_sched" ]; then
    add agent "Agente de atualização" 0 aviso "não está agendado: a atualização pela tela não funciona (pelo terminal, sim). Rode: sudo bash install/agent.sh --install"
  elif [ -n "$(find "$AGENT_STATE_DIR/last-ok" -mmin -5 2>/dev/null)" ]; then
    add agent "Agente de atualização" 0 ok "agendado ($agent_sched); falou com o painel pela última vez em $agent_last"
  elif [ -n "$agent_last" ]; then
    add agent "Agente de atualização" 0 aviso "agendado ($agent_sched), mas não fala com o painel desde $agent_last. O motivo está em deploy/agent/agent.log"
  else
    add agent "Agente de atualização" 0 aviso "agendado ($agent_sched), mas ainda não falou com o painel. Espere um minuto; se continuar, veja deploy/agent/agent.log"
  fi

  # ── Disco ──
  free_mb="$(free_disk_mb "$DEPLOY_DIR")"
  if [ "$free_mb" -lt 1024 ]; then add disk "Disco" 0 falha "só ${free_mb} MB livres: o banco pode parar de gravar. Apague backups antigos em backups/ ou aumente o disco"
  elif [ "$free_mb" -lt 5120 ]; then add disk "Disco" 0 aviso "${free_mb} MB livres: pouco espaço para backups e atualização"
  else add disk "Disco" 0 ok "$((free_mb / 1024)) GB livres"; fi

  # ── Log do Asterisk: as versões sem deploy/asterisk/logger.conf gravavam
  #    /var/log/asterisk/messages.log sem teto (20 GB numa instalação). A partir dele o log vai só
  #    para a saída do contêiner, que o Docker limita, mas o arquivo antigo fica no volume do
  #    contêiner: a atualização não apaga dado. Mede de dentro do contêiner, porque o volume é
  #    anônimo e, no disco da VPS, só o root o lê. ──
  if ! running asterisk; then
    add asterisk_log "Log do Asterisk" 0 aviso "não deu para medir porque o Asterisk não está rodando; resolva o Asterisk primeiro"
  else
    log_mb="$(dc exec -T asterisk du -sm /var/log/asterisk 2>/dev/null | awk 'NR == 1 { print $1 }')"
    case "$log_mb" in
      ""|*[!0-9]*) add asterisk_log "Log do Asterisk" 0 aviso "não deu para medir a pasta /var/log/asterisk do contêiner" ;;
      *) if [ "$log_mb" -ge "$ASTERISK_LOG_WARN_MB" ]; then
           add asterisk_log "Log do Asterisk" 0 aviso "a pasta de log do Asterisk ocupa ${log_mb} MB. É o messages.log das versões sem limite de log; o Asterisk desta versão não o grava mais, e o que ele diz fica em: docker compose -f deploy/docker-compose.yml logs asterisk. Para liberar o espaço (apaga esse histórico): docker compose -f deploy/docker-compose.yml exec asterisk truncate -s 0 /var/log/asterisk/messages.log"
         else
           # Desde quando a saída do contêiner guarda: o carimbo da primeira linha que o Docker
           # ainda tem. A leitura para na primeira linha. Sem carimbo legível, o ok fica sem ele.
           log_cid="$(dc ps -q asterisk 2>/dev/null | head -n 1 || true)"
           log_since=""
           if [ -n "$log_cid" ]; then
             log_since="$(docker logs -t "$log_cid" 2>&1 | head -n 1 | sed -n 's/^\([0-9]\{4\}-[0-9][0-9]-[0-9][0-9]\)T\([0-9][0-9]:[0-9][0-9]\)[0-9:.]*Z .*/\1 \2 UTC/p' || true)"
           fi
           add asterisk_log "Log do Asterisk" 0 ok "${log_mb} MB em /var/log/asterisk; o log corrente vai para a saída do contêiner, com teto${log_since:+, e guarda desde $log_since}"
         fi ;;
    esac
  fi

  # ── Firewall: a regra que decide o que entra nas portas que o Docker publica ──
  # A cadeia DOCKER-USER nasce vazia no boot, e quem a repõe é a unit que o `docker-user.sh apply`
  # grava. Por isso "a regra sumiu com a unit ligada" é desvio, e não "instalação sem firewall" — é
  # exatamente o caso em que a porta volta a aceitar de fora sem ninguém notar (medido em
  # 28/11/2026: a unit some, a regra some com o reboot, e nada reclamava). Quem fechou as portas à
  # mão, sem a unit, recebe o comando que fecha e persiste. Não é essencial: o sistema no ar com um
  # firewall aberto é código 2, e não a volta da atualização.
  fw_unit="deskvoice-docker-user.service"
  # As portas do comando que fecha: as que a unit grava, se ela existe; senão, as do SIP e do áudio.
  fw_ports="$(docker_user_unit_specs)"; fw_apply="bash install/docker-user.sh apply ${fw_ports:-5060/udp 10000:10200/udp}"
  fw_root=1; [ "$(id -u 2>/dev/null || echo 0)" = 0 ] || fw_root=0
  if ! command -v iptables >/dev/null 2>&1; then
    # No Debian o iptables mora em /usr/sbin, que só entra no PATH do administrador: sem root, não
    # achar o comando não quer dizer que ele não está instalado.
    if [ "$fw_root" = 0 ]; then
      add firewall "Firewall" 0 aviso "não achei o comando iptables no PATH deste usuário (no Debian ele fica em /usr/sbin/iptables, fora do PATH de quem não é administrador): rode sudo bash install/healthcheck.sh"
    else
      add firewall "Firewall" 0 aviso "não há iptables nesta máquina: não deu para ler a regra das portas publicadas"
    fi
  elif ! fw_chain="$(iptables -w 5 -S DOCKER-USER 2>/dev/null)"; then
    # Quem decide se pode ler é o próprio iptables, não o uid: usuário sem permissão e cadeia
    # ausente (Docker parado) falham no mesmo comando, e a mensagem é o que os separa.
    if [ "$fw_root" = 0 ]; then
      add firewall "Firewall" 0 aviso "não deu para ler a regra das portas publicadas sem permissão: rode sudo bash install/healthcheck.sh"
    else
      add firewall "Firewall" 0 aviso "a cadeia DOCKER-USER não existe (o Docker está parado?): não deu para ler a regra das portas publicadas"
    fi
  else
    fw_rules="$(printf '%s\n' "$fw_chain" | grep -c -- '--ctorigdstport' || true)"
    # A forma de antes do #426 (--dport, sem conntrack) fecha a porta, mas barra também a resposta de
    # áudio de uma ligação que o Asterisk abriu. O apply troca só a forma exata que a documentação
    # ensinava; a que tem interface ou outro filtro (como -i eth0) o show mostra e manda tirar à mão.
    fw_dport="$(printf '%s\n' "$fw_chain" | grep -- '--dport' | grep -v -- '--ctorigdstport' | grep -cE -- '-j (DROP|REJECT)' || true)"
    fw_fix="o apply ($fw_apply) troca pela nova só a forma exata sem interface (-p udp -m udp --dport <porta> -j DROP); para ver a regra e o que fazer com as outras: bash install/docker-user.sh show"
    fw_old="só a regra antiga com --dport, que fecha a porta mas barra também a resposta de áudio das ligações (a voz chega só de um lado): $fw_fix"
    # Ao lado da regra do kit, a antiga continua descartando a resposta de áudio: a porta está fechada,
    # mas não está certa. Medido no #653 numa instalação viva, com a voz chegando só de um lado.
    fw_also=""; [ "${fw_dport:-0}" -gt 0 ] && fw_also=". A cadeia tem também a regra antiga com --dport, que barra a resposta de áudio das ligações (a voz chega só de um lado): $fw_fix"
    if [ "${fw_rules:-0}" -eq 1 ]; then fw_word=regra; else fw_word=regras; fi
    if systemctl is-enabled "$fw_unit" >/dev/null 2>&1; then
      if [ "${fw_rules:-0}" -gt 0 ] && [ "${fw_dport:-0}" -gt 0 ]; then
        add firewall "Firewall" 0 aviso "portas publicadas fechadas: $fw_rules $fw_word do kit, e a unit $fw_unit as repõe no boot$fw_also"
      elif [ "${fw_rules:-0}" -gt 0 ]; then
        add firewall "Firewall" 0 ok "portas publicadas fechadas: $fw_rules $fw_word do kit, e a unit $fw_unit as repõe no boot"
      elif [ "${fw_dport:-0}" -gt 0 ]; then
        add firewall "Firewall" 0 falha "a unit $fw_unit está ligada mas a cadeia DOCKER-USER não tem a regra do kit, tem $fw_old"
      else
        add firewall "Firewall" 0 falha "a unit $fw_unit está ligada mas a cadeia DOCKER-USER não tem regra do kit: as portas publicadas voltaram a aceitar de fora. Rode: $fw_apply"
      fi
    elif [ "${fw_rules:-0}" -gt 0 ]; then
      # A regra ainda está na cadeia, e some no próximo boot: até lá, a porta está fechada.
      if [ -f "$DOCKER_USER_UNIT_FILE" ]; then
        add firewall "Firewall" 0 aviso "portas publicadas fechadas agora ($fw_rules $fw_word do kit), mas não voltam no boot: a unit $fw_unit está desligada. Para que voltem: sudo systemctl enable --now $fw_unit$fw_also"
      else
        add firewall "Firewall" 0 aviso "portas publicadas fechadas agora ($fw_rules $fw_word do kit), mas não voltam no boot: a unit $fw_unit não existe. Para gravá-la: $fw_apply$fw_also"
      fi
    elif [ -f "$DOCKER_USER_UNIT_FILE" ]; then
      # A unit foi gravada pelo apply e desligada depois: a instalação fechou as portas um dia.
      if [ "${fw_dport:-0}" -gt 0 ]; then
        add firewall "Firewall" 0 aviso "a unit $fw_unit está gravada mas desligada, e a cadeia DOCKER-USER tem $fw_old"
      else
        add firewall "Firewall" 0 aviso "a unit $fw_unit está gravada mas desligada, e a cadeia DOCKER-USER não tem regra do kit: as portas publicadas aceitam de fora. Para fechar de novo, agora e no boot: sudo systemctl enable --now $fw_unit"
      fi
    elif [ "${fw_dport:-0}" -gt 0 ]; then
      add firewall "Firewall" 0 aviso "as portas publicadas não têm regra do kit, têm $fw_old"
    else
      add firewall "Firewall" 0 aviso "as portas publicadas não são fechadas por regra do kit. Para fechar, e continuar fechado depois de reiniciar: $fw_apply"
    fi
  fi
fi

# ── Saída ──
exit_code=0
while IFS='|' read -r _ _ essential state _; do
  [ "$state" = falha ] || continue
  if [ "$essential" = 1 ]; then exit_code=1; elif [ "$exit_code" = 0 ]; then exit_code=2; fi
done <<EOF
$RESULTS
EOF

if [ "$as_json" = 1 ]; then
  printf '%s' "$RESULTS" | awk -F'|' -v code="$exit_code" '
    function esc(s) { gsub(/\\/, "\\\\", s); gsub(/"/, "\\\"", s); gsub(/[\001-\037]/, " ", s); return s }
    BEGIN { printf "{\"exit_code\":%s,\"checks\":[", code }
    NF >= 5 { printf "%s{\"id\":\"%s\",\"name\":\"%s\",\"essential\":%s,\"status\":\"%s\",\"detail\":\"%s\"}", (n++ ? "," : ""), $1, esc($2), ($3 == 1 ? "true" : "false"), $4, esc($5) }
    END { print "]}" }'
else
  printf '%s' "$RESULTS" | while IFS='|' read -r _ name _ state detail; do
    case "$state" in ok) color="$C_GRN" ;; aviso) color="$C_YLW" ;; *) color="$C_RED" ;; esac
    printf '  %s%-6s%s %-18s %s\n' "$color" "$state" "$C_OFF" "$name" "$detail"
  done
  case "$exit_code" in
    1) printf '\n  Há peça essencial fora do ar. Para pedir ajuda com tudo junto: bash install/diagnose.sh\n' ;;
    2) printf '\n  O sistema está no ar, com um item quebrado acima.\n' ;;
  esac
fi
exit "$exit_code"
