---
impact: nothing_changes
section: fixed
title: Linha de um PABX na mesma rede do servidor
---
A linha cujo endereço é um IP da rede local (uma central telefônica do escritório, como a Intelbras CIP 850) registrava, mas nenhuma ligação chegava e o áudio ficava mudo: a central anunciava o endereço interno do contêiner, que o PABX não alcança. Agora essa linha sai por um transporte próprio na porta 5062/udp, que anuncia o IP do servidor na rede local (`LAN_IP`, descoberto pelo instalador e preenchido pelo atualizador; `DESKVOICE_LAN_IP` troca), e a central manda áudio primeiro, porque há PABX que só começa a mandar depois de receber. As linhas da operadora pela internet não mudam. Crédito: @tarcisom.
