# 0002: o que se faz com um efeito incerto

- **Estado:** aceita
- **Data:** 2026-12-29
- **Quem decidiu:** construtor da fundação

## Contexto

Timeout, conexão caída e processo morto não dizem se o efeito aconteceu. Os dois produtos já trataram essa
dúvida como falha em algum caminho.

## Decisão

- A linha nasce `unknown`, antes da chamada. Não há estado "enviando": se ninguém gravar mais nada, ela já está certa.
- Enquanto `unknown`, chave e corpo não mudam, mesmo que quem chama traga outro corpo. O resultado avisa (`same_body: false`).
- Repetir exige uma de duas coisas: o receptor garante que a ausência é prova, ou declara por quanto tempo respeita
  a chave, e esse prazo não passou. A repetição usa a mesma chave até quando a ausência está provada, porque
  a primeira chamada ainda pode chegar.
- Logo depois de perder a resposta, a conferência só serve para achar. Ausência nesse instante não conta.
- `not_applied` fala da tentativa, e não da operação. Se uma anterior ficou sem resposta (`in_doubt`), a recusa
  da seguinte é gravada como `unknown`, com a mesma chave. Conexão recusada na repetição não diz nada da primeira.
- A dúvida só acaba pela negativa em três casos: uma pessoa disse; o receptor guardou a recusa sob a chave; ou
  venceu o `expires_at` enviado a um receptor que o respeita, e uma consulta feita depois disso prova a ausência.
- Depois de `not_applied` da operação, a tentativa seguinte leva chave nova: o receptor pode ter guardado a recusa sob a antiga.
- `applied` é aceito mesmo de quem já perdeu a vez, e a linha fica com a chave que o causou. As outras escritas
  exigem o token. O que se souber de outra chave da mesma operação fica em `other_keys`.
- Pedido sem identidade (`operationFor`): o mesmo corpo, ainda incerto, é a mesma operação. Corpo diferente é
  operação nova, porque daqui não se distingue texto refeito de outra intenção, e `unresolved` diz o que está
  pendente naquele lugar. Se outro pedido foi aplicado depois, o mesmo corpo também é novo: devolver o recibo
  velho diria que se voltou à sexta quando a agenda está na segunda.

## Alternativas descartadas

| Alternativa | Por que não |
|---|---|
| Exigir o token também para `applied` | Jogaria fora o único recibo de algo que aconteceu |
| Hash dos argumentos como chave | Sexta, segunda e sexta de novo são três intenções; a terceira receberia o recibo da primeira |
| Recusar corpo diferente com erro | Um modelo reescreve o texto a cada tentativa, e a operação nunca se resolveria |
| `honors_key: true`, sem prazo | Receptores esquecem a chave (o DeskcommCRM, em 24 h), e a repetição tardia duplicaria |
| Guardar o corpo para sempre | É dado pessoal sem uso depois de resolvido; o hash basta de prova |

## Consequências

**Boas:**

- Com receptor que cumpre o que declara, `runEffect` não repete um efeito por conta própria. Os caminhos que
  ainda podem duplicar deixam rastro: `unresolved`, quando o texto muda na incerteza, e `other_keys`, quando a
  pessoa disse que não saiu e tinha saído.

**Custos:**

- Com receptor que não respeita chave nem responde consulta, o incerto só sai por uma pessoa. O produto precisa ter essa tela.
- Recusa na repetição, sem `key_spent` nem prazo respeitado, deixa a operação em `unknown` até alguém conferir.
- Um receptor que declare garantia que não cumpre leva à duplicação, e daqui não dá para perceber.

## Quando rever

Se um caminho real acumular efeitos `unknown` que ninguém resolve.
