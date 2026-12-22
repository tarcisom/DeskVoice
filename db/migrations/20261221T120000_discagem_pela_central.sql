-- A linha que passa por uma central telefônica (PABX, como a Intelbras CIP 850) pede um código de rota antes do
-- número (em geral `0`) e o número no formato nacional ou local, não o internacional. `dial_prefix` é esse código
-- (só dígitos, `*` e `#`, até 6 caracteres; nulo, nada vai na frente). `number_format` diz como o destino brasileiro
-- é discado: `international` (55 + DDD + número, como sempre foi), `national` (DDD + número) ou `local` (sem o DDD
-- quando é o mesmo da linha). A linha antiga nasce `international` e sem código, e disca como antes.
alter table trunks
  add column dial_prefix text check (dial_prefix is null or dial_prefix ~ '^[0-9*#]{1,6}$'),
  add column number_format text not null default 'international' check (number_format in ('international', 'national', 'local'));
