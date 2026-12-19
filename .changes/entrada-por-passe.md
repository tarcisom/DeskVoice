---
impact: new_capability
section: added
title: Entrada por passe de uso único para o serviço integrado
---
O painel ganha a rota `GET /api/v1/auth/sso?ticket=...`: o navegador de quem vem do serviço integrado (o Atendimento Único) troca o passe de uso único pela sessão na empresa dele e cai direto em Ligações. Passe vencido, já usado, desconhecido ou de empresa indisponível volta para a tela de entrada, sem sessão e sem dizer mais nada. A conta aberta assim lembra a empresa para o próximo acesso. Crédito: @tarcisom.
