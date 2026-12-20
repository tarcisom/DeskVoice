---
impact: new_capability
section: added
title: Atendentes humanos do Atendimento Único na voz
---
A linha telefônica pode tocar direto para os atendentes do serviço integrado (o Atendimento Único), e a IA pode transferir a ligação para eles, escolhendo "Os atendentes do Atendimento Único" no bloco Transferência do agente. Se ninguém pega em 30 segundos, a linha dá sinal de ocupado e a transferência volta para a IA. Se a conexão do atendente cai (página recarregada, rede), o cliente ouve o sinal de espera por até 15 segundos enquanto ele volta. O atendente fala pelo navegador, sem SIP e pela mesma porta do painel, e também liga para fora, ele mesmo ou pela IA em nome dele, sempre pela política de ligações de saída. O serviço integrado pede tudo pelas rotas `/api/v1/service/organizations/{id}/voice/...` e recebe cada passo da chamada no endereço do CRM já configurado, com novas tentativas depois de 1, 5 e 30 segundos. A atualização acrescenta duas tabelas e uma coluna em agentes; nada muda para quem não usa o serviço integrado. Crédito: @tarcisom.
