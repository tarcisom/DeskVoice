---
impact: nothing_changes
section: added
title: Código para ligar para fora e formato do número, por linha
---
A linha ganhou dois campos para quando passa por uma central telefônica (PABX): o código que ela pede antes do número (em geral 0) e o formato do número discado (internacional com 55, nacional com DDD, ou local, sem DDD para o mesmo DDD da linha). Vale para a ligação de saída e para a transferência para um número de fora. A linha que já existe segue discando como antes. A atualização acrescenta duas colunas em `trunks`. Crédito: @tarcisom.
