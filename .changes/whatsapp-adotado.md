---
impact: new_capability
section: added
title: Atender a ligação do WhatsApp de um número conectado por outro sistema
---
O serviço integrado (o Atendimento Único) pode pedir que uma organização adote, pelo nome, uma sessão do WaCalls que ele já conectou na mesma instalação: `PUT /api/v1/service/organizations/{id}/whatsapp-adoption`. O motor passa a atender as ligações dessa sessão com o agente escolhido no bloco Ligação pelo WhatsApp, e nunca a desconecta. Suspender ou excluir a organização pelo serviço solta a sessão. `WACALLS_URL` (opcional, padrão `http://wacalls:8080`) aponta o motor para o WaCalls. Crédito: @tarcisom.
