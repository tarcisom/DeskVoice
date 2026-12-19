---
impact: nothing_changes
section: added
title: Painel sob um caminho base e embutível pelo mesmo site
---
A imagem do painel pode ser construída para sair sob um caminho base (`--build-arg PANEL_BASE_PATH=/voz`) e aceitar ser embutida num iframe do mesmo site (`--build-arg PANEL_FRAME_ANCESTORS=self`). Tudo o que o painel monta à mão (chamadas à API, eventos ao vivo, áudios, links de convite e de compartilhamento, retorno do OAuth, o endereço MCP, o áudio do navegador e o cookie da sessão) passa a sair dentro do caminho base. A tela de entrada explica por que o acesso pelo serviço integrado foi recusado (vencido, já usado, inválido ou empresa indisponível). Sem as duas variáveis nada muda: o painel sai na raiz e continua proibindo ser embutido. Crédito: @tarcisom.
