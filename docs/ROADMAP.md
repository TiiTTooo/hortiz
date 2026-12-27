# Roadmap do Hortiz

## Painel de status — fonte única (criado em 15/12/2026)
Regras (aprovadas pelo Tito em 14/12/2026):
- Este arquivo na `main` é o único roadmap do Hortiz. ChatGPT e Claude leem esta tabela antes de começar qualquer tarefa.
- O roadmap só muda dentro de um PR, junto com o código que o justifica. Quem termina a tarefa atualiza a tabela.
- Tito constrói pelo ChatGPT, que pode subir direto na `main`; o Claude revisa depois (commits, código, banco e segurança).
- Cada item tem **um** status, uma **prova** e a **origem**.
  - Status: `planejado`, `em construção`, `em produção`, `bloqueado` (espera decisão do Tito).
  - Prova: PR, migration, SHA ou teste executado. Sem prova, o item não é `em produção`.
  - Origem: `Tito` (decisão dele, com data) ou `sugestão` (de ChatGPT ou Claude; não construir sem o Tito confirmar).
- Regra própria do Hortiz (Tito 09/12): o app tem clientes pagantes. Mudança visual só depois de mockup aprovado; perguntar antes de mexer no Supabase.

### Em produção
Base levantada pelo histórico da `main` em 15/12; recursos anteriores a 12/2026 estão agrupados.
| Item | Prova | Origem | Falta |
| --- | --- | --- | --- |
| Pedidos, compras, despesas, preços e margens por loja (multi-loja, papéis dono/gerente/comprador/supervisor) | histórico da `main` até 11/2026 | Tito | — |
| Importação de planilha de pedido (CEI e outras lojas) com detecção de anomalia e cadastro de produto novo | commits de 07/09 a 25/10/2026 | Tito | — |
| Assinatura via Asaas: trial, carência de 1 dia útil, bloqueio só em pedidos/compras, aviso de vencida | commits de 10/08 a 20/10/2026 | Tito | — |
| Aparência clara/escura/automática e cor pessoal | SHA c15f9f3, 97a8012 (11/12) | Tito 11/12 | — |
| Celular: puxar para atualizar, rolagem nativa, HTML revalidado a cada navegação | SHA 3081bd3, b857b56, 4e9515e (13/12) | Tito 13/12 | — |
| Master: indicadores e cartão atualizam logo após salvar assinatura | SHA 863bf83 (13/12) | Tito 13/12 | — |
| Segurança: perfis não podem se promover a admin; chave do Asaas fora do navegador (RPC `salvar_config_asaas`) | PR #2 (SHA fc3080a) | Tito 14/12 (auditoria) | **urgente:** Tito trocar a chave do Asaas e salvar pelo painel (a antiga segue válida até lá); GitHub ainda mostra o deploy desse commit como "pendente" em 21/12 (conferir na Vercel) |
| Isolamento entre lojas: conta nova não entra em loja de outro cliente nem vê CNPJ, telefone e convites de terceiros | PR #8 (SHA aa36876) + migration `20261227000000_isolamento_entre_lojas` aplicada pelo Tito em 26/12 e conferida no banco em 27/12; `tests/isolamento_lojas.sh` com 16 verificações | Tito 26/12 (auditoria; aprovou publicar) | testar um cadastro por convite no app; exigir confirmação de e-mail no cadastro |
| Cortesia por loja, fim das recorrências duplicadas no Asaas e webhook que devolve erro para o Asaas reenviar | PR #4 (SHA fcb1559) + migration `20261218080000_cortesia_individual` aplicada pelo Tito e conferida em 22/12; funções publicadas pelo PR #7 (smart-service v18, asaas-webhook v7) | Tito 21/12 (aprovou publicar) | testar "Isenta — cortesia" numa loja real e conferir o encerramento da recorrência no Asaas |

### Em construção
| Item | Prova | Origem | Falta |
| --- | --- | --- | --- |

### Planejado (sugestão — Tito confirmar antes de construir)
| Item | Origem | Motivo |
| --- | --- | --- |
| CRM de clientes, conciliação completa das cobranças e dashboard novo do Master | sugestão (ChatGPT, PR #1 de 11/12, fechado) | listado como pendente no PR #1; sem decisão do Tito |
| Ligar a proteção contra senha vazada no Supabase | sugestão (Claude 14/12) | passo manual no painel do Supabase (Authentication) |

### Bloqueado (espera o Tito)
| Item | Pergunta |
| --- | --- |
| Redesenho visual completo | Tito encerrou em 09/12 ("deixa quieto") depois de recusar as direções A e B. Só retomar se ele pedir, com uma referência visual dele. |
