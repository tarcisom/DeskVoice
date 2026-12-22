---
impact: nothing_changes
section: fixed
title: Ligação muda com PABX que espera áudio do outro lado
---
Há central de PABX (a Intelbras CIP 850, por exemplo) que só começa a mandar o áudio dela depois de receber áudio de verdade do outro lado; o ruído de conforto do `rtp_keepalive` não basta. A ligação ficava muda até alguém falar daqui, e a IA que espera o "alô" não ouvia nada. Agora toda chamada do Asterisk começa com 200 ms de silêncio, antes da primeira fala. Medido numa CIP 850 de verdade: 200 ms destravam o áudio. Crédito: @tarcisom.
