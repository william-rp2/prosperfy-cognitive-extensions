# ProsperfyFinance — planejamento v3

Camada gerencial sobre os dados do Meu Pluggy. O banco SQLite do
`financeiro-pessoal-api` é a fonte única. A interface, a API e o MCP usam os
mesmos serviços: a regra de negócio existe uma vez, em `src/planning/`.

Nada aqui movimenta dinheiro. Não há PIX, transferência, pagamento nem
investimento. O que se grava é registro gerencial.

## Diagnóstico de partida (27/12/2026)

- O código em produção não estava commitado: vivia na árvore de trabalho de
  um branch sem relação. Foi preservado como está no commit
  `d6f7ccb` (linha de base) antes de qualquer mudança.
- Já existiam: sync Pluggy, contas, transações, faturas, categorias com
  `parent_id` e escopo pessoal/empresa, sobrescrita de categoria, rateio por
  percentual, regras por estabelecimento, vínculos (IOF, transferência
  própria, pagamento de fatura, estorno), comprovantes e parcelas.
- O que impedia o planejamento: categoria com nome único global (não dava
  para ter "Assinaturas" em Pessoal e em uma empresa), escopo fixo em duas
  opções, orçamento só como limite mensal, nenhuma noção de receita prevista,
  destinação, meta, permuta ou auditoria.

## Princípios

- Transação do banco nunca é alterada. Correção e rateio vão para
  `financial_tx_allocations`.
- Dinheiro em centavos inteiros; percentual em pontos-base (10000 = 100%).
  Na API, valores são texto com duas casas (`"1234.56"`).
- Pagamento de fatura e transferência entre contas próprias saem da conta
  de despesa. Crédito no cartão é estorno (despesa negativa).
- Proposta, meta e negociação nunca contam como dinheiro: não podem ser
  destinadas e não entram em saldo nem em resultado.
- Saldo bancário e saldo gerencial aparecem separados. O gerencial desconta
  o que já está destinado.
- Toda escrita grava `financial_audit_log` com origem (`ui`, `api`, `mcp`),
  autor, antes, depois e id da operação.
- Edição concorrente: cada registro tem `version`; quem manda
  `expectedVersion` desatualizado recebe 409.
- `Idempotency-Key`: a mesma chave devolve a mesma resposta e não duplica.

## Modelo de dados (migração 009)

| Tabela | Para quê |
|---|---|
| `financial_areas` | Árvore livre: Pessoal, empresas, projetos, centros de custo. Nada fixo no código além das sementes Pessoal, Prosperfy e ProsperScreen. |
| `financial_categories` | Reconstruída sem o nome único global. Ganha área, cor, ícone, descrição, status e versão. Nome único só entre irmãs ativas. Todas as categorias antigas continuam com o mesmo id. |
| `financial_tx_allocations` | Classificação e rateio gerencial por área e categoria, em valor e percentual. |
| `financial_budget_templates` | Despesa recorrente ou parcelada (periodicidade, vencimento, prioridade, natureza, responsável, forma de pagamento, cartão). |
| `financial_budget_items` | Despesa de um mês. Uma por template e mês (índice único). `detached` marca mês editado à parte. |
| `financial_budget_matches` | Pagamento identificado: transação (ou parte) ligada à despesa. |
| `financial_income_sources` / `financial_expected_incomes` / `financial_income_receipts` | Fonte, previsão por mês e recebimentos (parciais, múltiplos, com diferença). |
| `financial_funding_allocations` | Qual receita paga qual despesa, por valor ou percentual, com prioridade e histórico de transferência. |
| `financial_rules` / `financial_review_items` | Regras com condições e sugestão; fila de revisão com chave de deduplicação. |
| `financial_goals` / `financial_savings_plans` / `financial_barters` | Metas (valor vivo ou cenário), economias (potencial x confirmada) e permutas. |
| `financial_audit_log` / `financial_idempotency` | Auditoria e idempotência. |

A migração é segura para dados existentes: roda numa transação, reconstrói
`financial_categories` com chaves estrangeiras desligadas e executa
`PRAGMA foreign_key_check` antes do commit. Qualquer referência quebrada
desfaz tudo. Nenhum dado é apagado.

## Serviços

| Arquivo | O que faz |
|---|---|
| `structure.ts` | Áreas e categorias: criar, mover (sem ciclo), arquivar, caminho completo, `ensureCategoryPath`. |
| `ledger.ts` | Lê transações do banco e manuais como a gestão vê. Classifica e rateia; desfaz. |
| `budget.ts` | Recorrências que geram meses sem duplicar; editar um mês x a recorrência a partir de um mês (meses pagos e editados ficam); pagamentos parciais; status calculado. |
| `income.ts` | Fontes, previsões, recebimentos e candidatos de conciliação (nada concilia sozinho). |
| `funding.ts` | Destinação sem contar o mesmo dinheiro duas vezes; disponível previsto x confirmado; cobertura; despesas sem cobertura. |
| `rules.ts` | Regras, sugestões aprendidas, marketplaces para revisão humana, duplicadas, juros/tarifas, mudança de preço, serviço cancelado cobrando, entradas sem conciliação, despesas não previstas, divergências; classificação em lote. |
| `goals.ts` | Metas, simulador de ponto de equilíbrio (cliente atual mantém o preço; ticket novo só para cliente novo), economias, permutas. |
| `overview.ts` | Painel do mês, visão da empresa, planejado x realizado, três visões do cartão (contratado, parcelas por mês, saída de caixa) e consulta da auditoria. |
| `importer.ts` | Importação em lote com simulação (transação desfeita), deduplicação por `importKey` + `key` e relatório de inconsistências. |

## API

Prefixo `/api/finance/v3`, mesma autenticação Bearer do resto da API.
OpenAPI gerado da tabela de rotas: `GET /api/finance/v3/openapi.json`.

Cabeçalhos opcionais:

- `X-Finance-Origin`: `ui`, `api` ou `mcp`
- `X-Finance-Actor`: quem fez (o MCP manda o sujeito do token)
- `X-Operation-Id`: id da operação para a auditoria
- `X-Finance-Permissions`: permissões da identidade (o MCP manda); sem o cabeçalho, acesso total
- `Idempotency-Key`

Erros: `{ error, message, details, operationId }` com 400 (entrada inválida,
`details.field`), 403, 404, 409 (versão, duplicidade, dinheiro contado duas
vezes) e 422 (importação com problemas, nada gravado).

## Importação de janeiro/2027

1. Montar o JSON do plano (ver `docs/finance/MCP-FINANCE.md` no
   prosperfy-skills-mcp).
2. `POST /import/plan` com `dryRun: true` (padrão).
3. Corrigir até `issues` vazio; enviar com `dryRun: false`.
4. Rodar de novo não duplica.

Os registros importados são gerenciais (despesas planejadas, receitas
previstas, destinações). Nenhuma transação bancária é criada.

## Testes

`src/planning/planning.test.ts` cobre, com dados fictícios: migração e
categorias homônimas, áreas sem ciclo, rateio sem alterar a transação,
fatura sem dupla contagem, recorrência sem duplicar, edição de um mês,
pagamento parcial, transação usada duas vezes, parcelamento manual,
proposta que não é dinheiro, destinação acima do previsto, cobertura prevista
x recebida, reserva de dezembro para janeiro, transferência de destinação,
marketplace na revisão, duplicadas, ponto de equilíbrio, economia confirmada,
permuta fora do caixa, importação (simulação, aplicação, reimportação e
erro), idempotência, versão, permissão e erros estruturados.

O driver `better-sqlite3` foi para a versão 12: a 11 derrubava o processo no
Node 24 quando um statement era coletado depois de `close()`.
