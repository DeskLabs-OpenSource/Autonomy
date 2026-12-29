# Segurança

Relate falhas em particular, pela aba Security do repositório (Report a vulnerability). Não abra issue
pública. Só a versão mais nova recebe correção.

## O que a biblioteca garante, com teste

- Uma organização não lê, altera, reserva nem decide linha de outra, com um papel sem `BYPASSRLS`.
- A aplicação não altera nem apaga evento, e não troca conteúdo nem prazo de uma aprovação: falta permissão.
- Uma aprovação vale para um conteúdo exato, uma vez, dentro do prazo. Decisão tomada e uso gasto não voltam
  atrás nem com `update` direto: um gatilho recusa. O mesmo vale para efeito já aplicado.

## O que continua com o produto

- Pôr em `app.organization_id` a organização da credencial, nunca a do corpo do pedido.
- Conferir quem pode aprovar, cancelar e mudar limite. `decided_by` é registrado, e não autenticado:
  o papel da aplicação consegue pedir com um nome e aprovar com outro.
- Guardar o papel com `BYPASSRLS` só no processo que reserva trabalho.
- Mostrar o conteúdo inteiro da aprovação e tratá-lo como texto, não como HTML nem instrução.

Quem administra o banco pode tudo: o registro de eventos não prova nada contra o dono do servidor.
