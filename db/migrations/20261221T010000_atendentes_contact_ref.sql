-- A saída pedida pelo AU guarda o `contactRef` do pedido e o devolve em cada evento da chamada (§5.3). Quando a
-- resposta do `POST /voice/calls/outbound` se perde (o AU desiste em 8 s e a central origina assim mesmo), é por ele
-- que o AU liga a chamada ao pedido que fez. Referência opaca do AU, como o `requested_by`: nome e telefone do contato
-- continuam fora daqui. Nulo nas chamadas que o AU não pediu.
alter table attendant_calls add column contact_ref text check (contact_ref is null or length(contact_ref) between 1 and 200);
