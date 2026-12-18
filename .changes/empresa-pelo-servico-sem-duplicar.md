---
impact: nothing_changes
section: added
title: Criar empresa pelo serviço integrado sem duplicar
---
A criação de empresa pelo serviço integrado (o Atendimento Único) aceita um id externo opcional. Repetir o pedido com o mesmo id, por exemplo depois de uma resposta perdida, devolve a mesma empresa com o token do CRM atualizado, em vez de criar uma segunda; a empresa em exclusão recusa a repetição. Sem o id, nada muda. A atualização acrescenta uma coluna e um índice único à tabela de organizações. Crédito: @tarcisom.
