# Adiados

O critério geral: dois produtos com o mesmo problema medido, e uma parte comum que sobra depois de tirar
o domínio. Enquanto não houver, a peça fica no produto que a tem.

| Candidato | Por que não agora | O que faria entrar |
|---|---|---|
| Chave de exclusão (uma execução por contato, por conversa) | Só o DeskcommCRM precisa, e lá ela carrega regra de canal | Um segundo produto com o mesmo pedido, ou a adoção de `executions` pelo CRM, que depende dela |
| Prioridade e rodízio entre organizações na fila | `run_at` e ordem de chegada bastam nos fluxos lidos | Uma organização medida atrasando as outras |
| Aviso por `LISTEN/NOTIFY` | `nextWakeAt` mais um timer resolve; o canal é do produto. Quem não quer espera cria um gatilho `after insert` na própria migration | Os dois produtos criando o mesmo gatilho |
| Agenda recorrente (cron) | Um tem corrente que se reagenda; o outro, tabela própria presa a contato | Terceiro caso, sem contato |
| Cursor de entrega sobre `events` | A ordem de `position` não é a de confirmação, e corrigir isso custa uma trava ou o id da transação, que não sobrevive a restaurar o banco. Enfileirar uma execução na transação do fato entrega sem cursor | Consumidor que precise reler o passado em ordem |
| Disjuntor de ferramenta | Só o DeskcommCRM tem, preso ao tipo de ferramentas dele, e não achamos teste dos limiares | Segundo produto, com limiares medidos |
| Guarda de rede de saída | O DeskVoice tem completa; a do CRM não foi comparada a fundo | A comparação feita |
| Dono de cada id recebido do modelo | É domínio: depende de que registro é de quem | Forma comum que não cite nenhuma tabela |
| Memória do agente | Os dois modelos lidos têm chave, prazo e conteúdo diferentes, e a parte comum seria uma tabela vazia | Dois usos com o mesmo prazo, chave e apagamento |
| Cliente MCP | Existe SDK oficial | Falta que o SDK não cubra |
| Assinatura de webhook | O pacote `standardwebhooks` já faz | Nada previsto |
| Versão imutável de configuração de agente | Só o DeskcommCRM tem | O DeskVoice precisar voltar uma versão |
| Expurgo por prazo | O prazo é decisão de cada produto, e a aplicação não recebe `delete` | Os dois escrevendo a mesma função |
| Pacote publicado | Nenhum produto adotou | Dois produtos em produção com a mesma versão |
