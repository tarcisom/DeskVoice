---
impact: new_capability
section: added
title: API de serviço para o Atendimento Único
---
O painel ganha as rotas `/api/v1/service/organizations` para o serviço integrado (o Atendimento Único) criar a empresa dele já ligada ao CRM, suspendê-la, reativá-la com o token novo do CRM, pedir a exclusão e emitir o passe de entrada de uma pessoa. Elas não usam sessão: o serviço se autentica pelo segredo `SERVICE_TOKEN`, que o instalador gera em `deploy/app.env` (sem ele, as rotas respondem 503), e a sessão de suporte da instalação é recusada nelas. A empresa fundadora da instalação fica fora do alcance do serviço. Crédito: @tarcisom.
