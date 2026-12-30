---
impact: operator_action
section: changed
title: A gravação da conversa com o atendente fica em MP3, por 15 dias ou até o limite de horas
---

A conversa gravada com o atendente passa a ser guardada em MP3, que ocupa cerca de um oitavo do espaço do WAV. A conversão acontece sozinha quando a ligação termina; se ela falhar, o WAV fica e a linha do tempo da chamada avisa. O prazo de guarda cai de 90 para 15 dias, e o Atendimento Único pode gravar um limite de horas por empresa: passou do limite, saem as gravações mais antigas. As gravações em WAV que já existem continuam tocando e são convertidas na passagem diária. A gravação da conversa com a IA não muda. Crédito: @tarcisom.

## Requer atenção

Na primeira passagem do expurgo depois da atualização, as gravações de conversa com atendente com mais de 15 dias são apagadas. Essa passagem é a diária ou a que entra na fila, para já, quando o Atendimento Único grava um limite de horas. Se alguma gravação precisa ser guardada por mais tempo, copie o arquivo da pasta das gravações antes de atualizar.

Voltar para a versão anterior deixa sem uso os arquivos `.attendant.mp3` já convertidos: o código antigo não os conhece, então eles não tocam, não saem pelo prazo e não são apagados quando o titular pede. Se precisar voltar, cuide desses arquivos à mão na pasta das gravações.
