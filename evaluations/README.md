# Avaliações

Trinta e um cenários de autonomia, cada um com condição inicial, ação, evidência, critério, mecanismo e a
sabotagem que o derruba, em [`cenarios.json`](cenarios.json). O teste de mesmo ID está em
[`cenarios.test.ts`](cenarios.test.ts) e roda contra o [estúdio](../examples/estudio-audiovisual), com
Postgres de verdade e o Mural em outro processo.

```sh
npm run evaluate                       # cenários e verificador do Protocol; grava resultado.json
node evaluations/sabotage.ts           # quebra o mecanismo de cada cenário e exige que ele caia
node evaluations/sabotage.ts C07 C14   # só alguns
```

| Resultado | Significa |
|---|---|
| `passou` | conferido agora |
| `falhou` | o critério não foi cumprido; o comando termina com erro |
| `não medido` | sem teste, pulado, ou prova que cabe ao produto. **Não é aprovação** |

O que estes cenários não dizem: nada sobre a qualidade de um modelo de linguagem, porque os agentes são
funções fixas; nada sobre carga; e nada sobre produtos reais. O verificador ocupa o lugar da rede quando
confere as ações que o estúdio pede; o resto passa por HTTP.

Na maioria dos cenários o relógio do estúdio é adiantado em vez de esperar. C04 e C17 usam um processo
separado, e C04 o mata com SIGKILL.
