-- A saída da IA pedida pelo AU (`attendant_calls.origin = 'ai_outbound'`) pode ser passada pela IA aos
-- atendentes. Aí a chamada tem dois fins para o AU: o da ponte com o atendente (`ended`, `missed`,
-- `returned_to_ai`, em `terminal_type`) e o resultado da saída (`outbound_result`, posto pela rotina
-- `summarize_call`, quase sempre antes do fim da ponte). Cada um tem o seu cadeado, para um não engolir o outro.
alter table attendant_calls add column result_queued boolean not null default false;
