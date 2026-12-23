-- Quem ligou, como a linha informou, quando não é um telefone que se lê em E.164: o ramal do PABX ("22") ou o número
-- local sem DDD. `calls.from_e164` continua nulo (é telefone, e as rotinas ligam e escrevem para ele); este texto só vai
-- no `from` do evento para o AU, para o atendente ver quem chama. Nulo quando a linha não informou nada.
alter table attendant_calls add column caller_text text check (caller_text is null or length(caller_text) between 1 and 40);
