import { createHash, randomUUID } from 'node:crypto'

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'

import type { FinanceDb } from '../finance/db.js'
import { type Actor, type Origin, PlanningError, nowIso } from '../planning/common.js'
import { type PlanningServices, createPlanningServices } from '../planning/services.js'
import type { TxSource } from '../planning/ledger.js'

export const PERMISSIONS = ['read', 'classify', 'plan', 'goals', 'reconcile', 'admin'] as const
export type Permission = (typeof PERMISSIONS)[number]

interface RouteSpec {
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE'
  path: string
  permission: Permission
  summary: string
  /** Body or query fields, for the OpenAPI document. */
  fields?: string
  handler: (ctx: { s: PlanningServices; actor: Actor; params: Record<string, string>; query: Record<string, string | undefined>; body: Record<string, unknown> }) => unknown
}

const PREFIX = '/api/finance/v3'

const ORIGINS = new Set<Origin>(['ui', 'api', 'mcp'])

function q(query: Record<string, string | undefined>, key: string) {
  const value = query[key]
  return value === undefined || value === '' ? undefined : value
}

function n(value: string | undefined) {
  return value === undefined ? undefined : Number(value)
}

function bool(value: string | undefined) {
  return value === '1' || value === 'true'
}

export const ROUTES: RouteSpec[] = [
  // ---- structure
  { method: 'GET', path: '/areas', permission: 'read', summary: 'Lista áreas, empresas, projetos e centros de custo.', fields: 'includeArchived', handler: ({ s, query }) => ({ areas: s.structure.listAreas(bool(query.includeArchived)) }) },
  { method: 'POST', path: '/areas', permission: 'admin', summary: 'Cria área/empresa/projeto/centro de custo.', fields: 'name*, parentId, kind(personal|company|project|cost_center), color, icon, description, sortOrder', handler: ({ s, body, actor }) => s.structure.createArea(body, actor) },
  { method: 'PATCH', path: '/areas/:id', permission: 'admin', summary: 'Edita, move ou arquiva uma área.', fields: 'name, parentId, kind, color, icon, description, sortOrder, status(active|archived), expectedVersion', handler: ({ s, params, body, actor }) => s.structure.updateArea(params.id, body, actor) },
  { method: 'POST', path: '/areas/:id/archive', permission: 'admin', summary: 'Arquiva uma área.', fields: 'expectedVersion', handler: ({ s, params, body, actor }) => s.structure.archiveArea(params.id, body, actor) },
  { method: 'GET', path: '/categories', permission: 'read', summary: 'Árvore de categorias com caminho completo.', fields: 'areaId, kind, includeArchived', handler: ({ s, query }) => s.structure.listCategories({ areaId: q(query, 'areaId'), kind: q(query, 'kind'), includeArchived: bool(query.includeArchived) }) },
  { method: 'POST', path: '/categories', permission: 'admin', summary: 'Cria categoria ou subcategoria. Com path ("A > B > C") cria os níveis que faltam.', fields: 'name* | path*, parentId, kind(expense|income|both), areaId, color, icon, description', handler: ({ s, body, actor }) => (typeof body.path === 'string' && body.path.includes('>') ? s.structure.presentCategory(s.structure.ensureCategoryPath(String(body.path).split('>'), { areaId: (body.areaId as string) ?? null, kind: body.kind as string }, actor)) : s.structure.createCategory(body, actor)) },
  { method: 'PATCH', path: '/categories/:id', permission: 'admin', summary: 'Edita, move ou arquiva uma categoria. Não altera transações.', fields: 'name, parentId, kind, areaId, color, icon, description, status, expectedVersion', handler: ({ s, params, body, actor }) => s.structure.updateCategory(params.id, body, actor) },
  { method: 'POST', path: '/categories/:id/archive', permission: 'admin', summary: 'Arquiva a categoria e suas filhas. O histórico continua legível.', fields: 'expectedVersion', handler: ({ s, params, body, actor }) => s.structure.archiveCategory(params.id, body, actor) },

  // ---- transactions (management view)
  { method: 'GET', path: '/transactions', permission: 'read', summary: 'Transações do mês como a gestão vê: fatura e transferência fora, rateio por área.', fields: 'month*, accountId, areaId, onlyUnclassified, flow', handler: ({ s, query }) => s.transactionsView({ month: q(query, 'month'), accountId: q(query, 'accountId'), areaId: q(query, 'areaId'), onlyUnclassified: bool(query.onlyUnclassified), flow: q(query, 'flow') }) },
  { method: 'POST', path: '/transactions/:source/:id/classify', permission: 'classify', summary: 'Classifica ou rateia uma transação (valores ou percentuais). A transação do banco não muda.', fields: 'pieces*: [{areaId, categoryId, amount | percent}]', handler: ({ s, params, body, actor }) => s.ledger.classify(params.source as TxSource, params.id, Array.isArray(body.pieces) ? (body.pieces as Array<Record<string, unknown>>) : [body], actor) },
  { method: 'POST', path: '/transactions/:source/:id/unclassify', permission: 'classify', summary: 'Desfaz a classificação/rateio gerencial.', handler: ({ s, params, actor }) => s.ledger.unclassify(params.source as TxSource, params.id, actor) },
  { method: 'POST', path: '/transactions/bulk-classify', permission: 'classify', summary: 'Classifica até 200 transações de uma vez.', fields: 'transactions*: [{source, transactionId}], categoryId, areaId', handler: ({ s, body, actor }) => s.rules.bulkClassify(body, actor) },

  // ---- budget
  { method: 'GET', path: '/budget/templates', permission: 'read', summary: 'Despesas recorrentes e parcelamentos manuais.', fields: 'status, areaId', handler: ({ s, query }) => s.budget.listTemplates({ status: q(query, 'status'), areaId: q(query, 'areaId') }) },
  { method: 'POST', path: '/budget/templates', permission: 'plan', summary: 'Cria despesa recorrente/parcelada e gera os meses (sem duplicar).', fields: 'name*, amount* | totalAmount, periodicity(monthly|bimonthly|quarterly|semiannual|yearly|installments), totalInstallments, startMonth*, endMonth, dueDay, categoryId, areaId, priority, nature, responsible, paymentMethod, cardLabel, notes, generateUntil, externalKey', handler: ({ s, body, actor }) => s.budget.createTemplate(body, actor) },
  { method: 'PATCH', path: '/budget/templates/:id', permission: 'plan', summary: 'Altera a recorrência a partir de fromMonth. Meses pagos ou editados à parte ficam como estão.', fields: 'fromMonth, (campos do template), expectedVersion', handler: ({ s, params, body, actor }) => s.budget.updateTemplate(params.id, body, actor) },
  { method: 'POST', path: '/budget/templates/:id/cancel', permission: 'plan', summary: 'Cancela a recorrência a partir de fromMonth.', fields: 'fromMonth, expectedVersion', handler: ({ s, params, body, actor }) => s.budget.cancelTemplate(params.id, body, actor) },
  { method: 'POST', path: '/budget/generate', permission: 'plan', summary: 'Gera os meses que faltam de todas as recorrências até until.', fields: 'until*', handler: ({ s, body, actor }) => s.budget.generateAll(String(body.until ?? ''), actor) },
  { method: 'GET', path: '/budget/items', permission: 'read', summary: 'Itens do orçamento, com planejado, realizado, cobertura e status calculado.', fields: 'month, from, to, areaId, categoryId, status', handler: ({ s, query }) => s.budget.listItems({ month: q(query, 'month'), from: q(query, 'from'), to: q(query, 'to'), areaId: q(query, 'areaId'), categoryId: q(query, 'categoryId'), status: q(query, 'status') }) },
  { method: 'POST', path: '/budget/items', permission: 'plan', summary: 'Cria despesa planejada de um mês.', fields: 'month*, name*, amount*, dueDate, categoryId, areaId, priority, nature, responsible, paymentMethod, status, notes, externalKey', handler: ({ s, body, actor }) => s.budget.createItem(body, actor) },
  { method: 'GET', path: '/budget/items/:id', permission: 'read', summary: 'Um item do orçamento.', handler: ({ s, params }) => s.budget.getItem(params.id) },
  { method: 'PATCH', path: '/budget/items/:id', permission: 'plan', summary: 'Edita só este mês (a recorrência não muda).', fields: 'name, amount, dueDate, categoryId, areaId, priority, nature, responsible, paymentMethod, status, notes, expectedVersion', handler: ({ s, params, body, actor }) => s.budget.updateItem(params.id, body, actor) },
  { method: 'POST', path: '/budget/items/:id/match', permission: 'reconcile', summary: 'Liga uma transação (ou parte) ao item: vira realizado.', fields: 'transactionId*, source(pluggy|manual), amount', handler: ({ s, params, body, actor }) => s.budget.matchTransaction(params.id, body, actor) },
  { method: 'POST', path: '/budget/items/:id/unmatch', permission: 'reconcile', summary: 'Desfaz o vínculo com a transação.', fields: 'transactionId*, source', handler: ({ s, params, body, actor }) => s.budget.unmatchTransaction(params.id, body, actor) },
  { method: 'POST', path: '/budget/copy-month', permission: 'plan', summary: 'Copia o orçamento de um mês para outro sem duplicar.', fields: 'fromMonth*, toMonth*', handler: ({ s, body, actor }) => s.budget.copyMonth(String(body.fromMonth ?? ''), String(body.toMonth ?? ''), actor) },
  { method: 'GET', path: '/budget/vs-actual', permission: 'read', summary: 'Planejado x realizado por mês num período.', fields: 'from*, to*, areaId, categoryId', handler: ({ s, query }) => s.overview.budgetVsActual({ from: q(query, 'from') ?? '', to: q(query, 'to') ?? '', areaId: q(query, 'areaId'), categoryId: q(query, 'categoryId') }) },

  // ---- income
  { method: 'GET', path: '/income/sources', permission: 'read', summary: 'Fontes de receita com histórico de recebimentos.', fields: 'status, areaId', handler: ({ s, query }) => s.income.listSources({ status: q(query, 'status'), areaId: q(query, 'areaId') }) },
  { method: 'POST', path: '/income/sources', permission: 'plan', summary: 'Cria fonte de receita e gera as previsões dos meses.', fields: 'name*, amount*, kind(client|salary|asset_sale|family|food_benefit|advertiser|business_profit|other), periodicity(once|monthly|...|installments), totalInstallments, startMonth*, endMonth, expectedDay, categoryId, areaId, restrictions, initialStatus, notes, externalKey', handler: ({ s, body, actor }) => s.income.createSource(body, actor) },
  { method: 'PATCH', path: '/income/sources/:id', permission: 'plan', summary: 'Altera a fonte a partir de fromMonth.', fields: 'fromMonth, (campos da fonte), expectedVersion', handler: ({ s, params, body, actor }) => s.income.updateSource(params.id, body, actor) },
  { method: 'GET', path: '/income/expected', permission: 'read', summary: 'Receitas previstas/recebidas. countsAsMoney=false para proposta, meta, negociação.', fields: 'month, from, to, status, sourceId, areaId', handler: ({ s, query }) => s.income.listExpected({ month: q(query, 'month'), from: q(query, 'from'), to: q(query, 'to'), status: q(query, 'status'), sourceId: q(query, 'sourceId'), areaId: q(query, 'areaId') }) },
  { method: 'POST', path: '/income/expected', permission: 'plan', summary: 'Cria receita prevista avulsa (ou proposta, meta, negociação).', fields: 'month*, name*, amount*, status(expected|negotiating|proposal|goal), expectedDate, sourceId, categoryId, areaId, notes, externalKey', handler: ({ s, body, actor }) => s.income.createExpected(body, actor) },
  { method: 'PATCH', path: '/income/expected/:id', permission: 'plan', summary: 'Edita uma receita prevista.', fields: 'name, amount, expectedDate, status, categoryId, areaId, notes, expectedVersion', handler: ({ s, params, body, actor }) => s.income.updateExpected(params.id, body, actor) },
  { method: 'POST', path: '/income/expected/:id/receipts', permission: 'reconcile', summary: 'Registra recebimento (parcial, diferente ou múltiplo), com ou sem transação bancária.', fields: 'transactionId, source, amount, receivedAt, notes', handler: ({ s, params, body, actor }) => s.income.recordReceipt(params.id, body, actor) },
  { method: 'DELETE', path: '/income/receipts/:id', permission: 'reconcile', summary: 'Desfaz um recebimento.', handler: ({ s, params, actor }) => s.income.removeReceipt(params.id, actor) },
  { method: 'GET', path: '/income/reconciliation', permission: 'read', summary: 'Entradas do mês não conciliadas, com candidatas e confiança.', fields: 'month*', handler: ({ s, query }) => s.income.reconciliationCandidates(q(query, 'month') ?? '') },

  // ---- funding
  { method: 'GET', path: '/funding', permission: 'read', summary: 'Destinações (qual receita paga qual despesa).', fields: 'month, expectedIncomeId, budgetItemId, includeHistory', handler: ({ s, query }) => s.funding.list({ month: q(query, 'month'), expectedIncomeId: q(query, 'expectedIncomeId'), budgetItemId: q(query, 'budgetItemId'), includeHistory: bool(query.includeHistory) }) },
  { method: 'POST', path: '/funding', permission: 'plan', summary: 'Destina parte de uma receita a uma despesa (valor fixo ou percentual). Recusa contar o mesmo dinheiro duas vezes.', fields: 'expectedIncomeId*, budgetItemId*, amount | percent, priority, notes, externalKey', handler: ({ s, body, actor }) => s.funding.create(body, actor) },
  { method: 'PATCH', path: '/funding/:id', permission: 'plan', summary: 'Altera valor/percentual/prioridade de uma destinação.', fields: 'amount | percent, priority, notes, expectedVersion', handler: ({ s, params, body, actor }) => s.funding.update(params.id, body, actor) },
  { method: 'POST', path: '/funding/:id/cancel', permission: 'plan', summary: 'Cancela uma destinação (fica no histórico).', fields: 'expectedVersion', handler: ({ s, params, body, actor }) => s.funding.cancel(params.id, body, actor) },
  { method: 'POST', path: '/funding/:id/transfer', permission: 'plan', summary: 'Transfere a destinação para outra despesa, mantendo histórico.', fields: 'budgetItemId*, amount | percent, notes, expectedVersion', handler: ({ s, params, body, actor }) => s.funding.transfer(params.id, body, actor) },
  { method: 'GET', path: '/funding/available', permission: 'read', summary: 'Por receita: previsto, recebido, comprometido, disponível (previsto e confirmado).', fields: 'month, from, to, areaId', handler: ({ s, query }) => s.funding.availableFunds({ month: q(query, 'month'), from: q(query, 'from'), to: q(query, 'to'), areaId: q(query, 'areaId') }) },
  { method: 'GET', path: '/funding/unfunded', permission: 'read', summary: 'Despesas do mês sem cobertura suficiente.', fields: 'month*, areaId', handler: ({ s, query }) => s.funding.unfunded(q(query, 'month') ?? '', q(query, 'areaId')) },
  { method: 'GET', path: '/funding/coverage', permission: 'read', summary: 'Cobertura por despesa: por receitas previstas e só por receitas recebidas.', fields: 'month*, areaId', handler: ({ s, query }) => s.funding.coverage(q(query, 'month') ?? '', q(query, 'areaId')) },

  // ---- rules and review
  { method: 'GET', path: '/rules', permission: 'read', summary: 'Regras de classificação (v3 e legadas por estabelecimento).', fields: 'includeInactive', handler: ({ s, query }) => s.rules.listRules(bool(query.includeInactive)) },
  { method: 'POST', path: '/rules', permission: 'classify', summary: 'Cria regra. Marketplaces viram revisão humana por padrão.', fields: 'name, conditions*{merchantContains, descriptionContains, document, accountId, minAmount, maxAmount, exactAmount, flow, currency, recurringOnly}, suggestion*{categoryId, areaId, budgetTemplateId, incomeSourceId}, mode(suggest|review), priority', handler: ({ s, body, actor }) => s.rules.createRule(body, actor) },
  { method: 'PATCH', path: '/rules/:id', permission: 'classify', summary: 'Edita, ativa ou desativa regra.', fields: 'name, conditions, suggestion, mode, priority, status, expectedVersion', handler: ({ s, params, body, actor }) => s.rules.updateRule(params.id, body, actor) },
  { method: 'POST', path: '/rules/:id/deactivate', permission: 'classify', summary: 'Desativa a regra.', fields: 'expectedVersion', handler: ({ s, params, body, actor }) => s.rules.deactivateRule(params.id, body, actor) },
  { method: 'GET', path: '/rules/:id/preview', permission: 'read', summary: 'O que a regra pegaria hoje, sem aplicar.', handler: ({ s, params }) => s.rules.previewRule(params.id) },
  { method: 'GET', path: '/review', permission: 'read', summary: 'Central de revisão: sem categoria, sugestões, marketplaces, duplicadas, juros/tarifas, preço mudou, serviço cancelado cobrando, receitas não conciliadas, despesas não previstas, divergências.', fields: 'month (varre antes), kind, status, limit', handler: ({ s, query }) => s.rules.listReview({ month: q(query, 'month'), kind: q(query, 'kind'), status: q(query, 'status'), limit: n(q(query, 'limit')) }) },
  { method: 'POST', path: '/review/scan', permission: 'classify', summary: 'Varre um mês e cria os itens de revisão (idempotente).', fields: 'month*', handler: ({ s, body }) => s.rules.scan(String(body.month ?? '')) },
  { method: 'POST', path: '/review/:id/resolve', permission: 'classify', summary: 'Resolve item: accept (sugestão), classify (pieces), match (budgetItemId) ou dismiss.', fields: 'action*, pieces, categoryId, areaId, budgetItemId, amount, note', handler: ({ s, params, body, actor }) => s.rules.resolve(params.id, body, actor) },

  // ---- goals, savings, barters
  { method: 'GET', path: '/goals', permission: 'read', summary: 'Metas com progresso (valor vivo quando ligada a dados).', fields: 'status, areaId, kind', handler: ({ s, query }) => s.goals.list({ status: q(query, 'status'), areaId: q(query, 'areaId'), kind: q(query, 'kind') }) },
  { method: 'POST', path: '/goals', permission: 'goals', summary: 'Cria meta financeira ou comercial.', fields: 'name*, target*, metric(amount|count), kind(financial|commercial), direction(increase|decrease), baseline, current, deadline, areaId, owner, link{type(net_result|income_received|expense_total), areaId, from, to}, scenario(entrada do simulador), notes', handler: ({ s, body, actor }) => s.goals.create(body, actor) },
  { method: 'PATCH', path: '/goals/:id', permission: 'goals', summary: 'Edita meta.', fields: '(campos da meta), expectedVersion', handler: ({ s, params, body, actor }) => s.goals.update(params.id, body, actor) },
  { method: 'POST', path: '/simulate/break-even', permission: 'read', summary: 'Ponto de equilíbrio e novos clientes necessários. Clientes atuais mantêm o preço; o novo ticket vale só para os novos.', fields: 'currentClients[{name, monthlyRevenue}] | currentRevenue, monthlyCosts | costsFromBudget{areaId, month}, desiredNetProfit, newClientTicket*, taxPercent, variableCostPerClient', handler: ({ s, body }) => s.goals.simulateBreakEven(body as never) },
  { method: 'GET', path: '/savings', permission: 'read', summary: 'Planos de economia: potencial x confirmada.', fields: 'status, areaId', handler: ({ s, query }) => s.goals.listSavings({ status: q(query, 'status'), areaId: q(query, 'areaId') }) },
  { method: 'POST', path: '/savings', permission: 'goals', summary: 'Cria plano de economia (não mexe no orçamento até confirmar).', fields: 'name, action(cancel|renegotiate|downgrade|barter|switch_supplier|new_income|other), templateId, currentAmount, targetAmount*, deadline, areaId, status(idea|negotiating), notes', handler: ({ s, body, actor }) => s.goals.createSaving(body, actor) },
  { method: 'PATCH', path: '/savings/:id', permission: 'goals', summary: 'Atualiza; status=confirmed aplica o novo valor na recorrência a partir de effectiveMonth.', fields: 'status, targetAmount, confirmedAmount, effectiveMonth, currentAmount, deadline, notes, expectedVersion', handler: ({ s, params, body, actor }) => s.goals.updateSaving(params.id, body, actor) },
  { method: 'GET', path: '/barters', permission: 'read', summary: 'Permutas (benefício não monetário, nunca conta como caixa).', fields: 'status', handler: ({ s, query }) => s.goals.listBarters({ status: q(query, 'status') }) },
  { method: 'POST', path: '/barters', permission: 'goals', summary: 'Registra permuta.', fields: 'partner*, description*, monthlyValue, weGive, weReceive, templateId, areaId, startMonth, endMonth, status, notes', handler: ({ s, body, actor }) => s.goals.createBarter(body, actor) },
  { method: 'PATCH', path: '/barters/:id', permission: 'goals', summary: 'Atualiza permuta.', fields: '(campos), expectedVersion', handler: ({ s, params, body, actor }) => s.goals.updateBarter(params.id, body, actor) },

  // ---- overview
  { method: 'GET', path: '/overview/month', permission: 'read', summary: 'Painel do mês: banco, receitas, despesas, saldo gerencial, reservas, déficit, vencimentos, alertas, metas.', fields: 'month*, areaId', handler: ({ s, query }) => s.overview.month({ month: q(query, 'month') ?? '', areaId: q(query, 'areaId') }) },
  { method: 'GET', path: '/overview/business', permission: 'read', summary: 'Visão de uma empresa/projeto: faturamento, custos, lucro, ponto de equilíbrio, parcelas, evolução.', fields: 'areaId*, month*, months', handler: ({ s, query }) => s.overview.business({ areaId: q(query, 'areaId') ?? '', month: q(query, 'month') ?? '', months: n(q(query, 'months')) }) },
  { method: 'GET', path: '/cards/contracted', permission: 'read', summary: 'Visão 1: investimento total contratado em parcelamentos.', fields: 'areaId', handler: ({ s, query }) => s.overview.contracted({ areaId: q(query, 'areaId') }) },
  { method: 'GET', path: '/cards/installments', permission: 'read', summary: 'Visão 2: parcelas previstas por mês.', fields: 'areaId, months', handler: ({ s, query }) => s.overview.installmentProjection({ areaId: q(query, 'areaId'), months: n(q(query, 'months')) }) },
  { method: 'GET', path: '/cards/cash-outflows', permission: 'read', summary: 'Visão 3: saídas efetivas de caixa (fatura conta uma vez).', fields: 'from*, to*', handler: ({ s, query }) => s.overview.cashOutflows({ from: q(query, 'from') ?? '', to: q(query, 'to') ?? '' }) },

  // ---- import, audit
  { method: 'POST', path: '/import/plan', permission: 'plan', summary: 'Importa plano em lote (áreas, categorias, despesas, receitas, destinações). dryRun=true (padrão) simula e devolve o relatório.', fields: 'importKey*, dryRun, allowPartial, areas[], categories[], expenses[], incomes[], fundings[]', handler: ({ s, body, actor }) => s.importer.run(body, actor) },
  { method: 'GET', path: '/audit', permission: 'read', summary: 'Histórico de alterações (origem, ator, antes/depois).', fields: 'entity, entityId, origin, from, limit', handler: ({ s, query }) => s.overview.audit({ entity: q(query, 'entity'), entityId: q(query, 'entityId'), origin: q(query, 'origin'), from: q(query, 'from'), limit: n(q(query, 'limit')) }) },
]

export function registerPlanningRoutes(app: FastifyInstance, db: FinanceDb) {
  const services = createPlanningServices(db)

  app.get(`${PREFIX}/openapi.json`, async () => openApi())

  for (const route of ROUTES) {
    app.route({
      method: route.method,
      url: `${PREFIX}${route.path}`,
      handler: async (request, reply) => handle(route, request, reply, services, db),
    })
  }
  return services
}

async function handle(route: RouteSpec, request: FastifyRequest, reply: FastifyReply, services: PlanningServices, db: FinanceDb) {
  const actor = actorOf(request)
  const granted = permissionsOf(request)
  if (granted && !granted.has(route.permission) && !granted.has('admin')) {
    return reply.code(403).send({ error: 'permission_denied', message: `Esta identidade não tem a permissão "${route.permission}".`, permission: route.permission })
  }
  const body = (request.body && typeof request.body === 'object' ? request.body : {}) as Record<string, unknown>
  const idempotencyKey = route.method !== 'GET' ? headerValue(request, 'idempotency-key') : null
  const routeKey = `${route.method} ${route.path}`
  const hash = idempotencyKey ? createHash('sha256').update(JSON.stringify({ p: request.params, b: body })).digest('hex') : ''
  if (idempotencyKey) {
    const stored = db.prepare('SELECT * FROM financial_idempotency WHERE key = ?').get(idempotencyKey) as
      | { route: string; request_hash: string; status_code: number; response: string }
      | undefined
    if (stored) {
      if (stored.route !== routeKey || stored.request_hash !== hash) {
        return reply.code(409).send({ error: 'idempotency_key_reused', message: 'Esta Idempotency-Key já foi usada para outra operação.' })
      }
      return reply.code(stored.status_code).header('idempotent-replay', 'true').send(JSON.parse(stored.response))
    }
  }
  try {
    const result = route.handler({
      s: services,
      actor,
      params: request.params as Record<string, string>,
      query: request.query as Record<string, string | undefined>,
      body,
    })
    const status = route.method === 'POST' && !(result as { deduplicated?: boolean } | null)?.deduplicated && /\/(areas|categories|templates|items|sources|expected|funding|rules|goals|savings|barters)$/.test(route.path) ? 201 : 200
    if (idempotencyKey) {
      db.prepare('INSERT OR IGNORE INTO financial_idempotency (key, route, request_hash, status_code, response, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(
        idempotencyKey,
        routeKey,
        hash,
        status,
        JSON.stringify(result ?? null),
        nowIso(),
      )
    }
    reply.header('x-operation-id', actor.operationId)
    return reply.code(status).send(result ?? null)
  } catch (error) {
    if (error instanceof PlanningError) {
      return reply.code(error.status).send({ error: error.code, message: error.message, details: error.details ?? null, operationId: actor.operationId })
    }
    if (error instanceof Error && /SQLITE_CONSTRAINT/.test((error as { code?: string }).code ?? '')) {
      return reply.code(409).send({ error: 'constraint_violation', message: 'A operação conflita com um registro existente.', operationId: actor.operationId })
    }
    request.log.error({ err: error, route: routeKey }, 'planning route failed')
    return reply.code(500).send({ error: 'internal_error', message: 'Falha interna. Nada foi gravado.', operationId: actor.operationId })
  }
}

function headerValue(request: FastifyRequest, name: string) {
  const value = request.headers[name]
  const text = Array.isArray(value) ? value[0] : value
  return text && text.length <= 200 ? text : null
}

/** The MCP and the UI say who they are. Free text is cut and cleaned before it reaches the audit log. */
function actorOf(request: FastifyRequest): Actor {
  const origin = (headerValue(request, 'x-finance-origin') ?? 'api').toLowerCase() as Origin
  const actor = (headerValue(request, 'x-finance-actor') ?? origin).replace(/[^\w.@:-]/g, '').slice(0, 80) || 'api'
  return {
    origin: ORIGINS.has(origin) ? origin : 'api',
    actor,
    operationId: (headerValue(request, 'x-operation-id') ?? randomUUID()).replace(/[^\w-]/g, '').slice(0, 64) || randomUUID(),
  }
}

/**
 * The MCP sends the permissions of the agent identity. The UI and direct
 * API calls with the service token send none and get full access.
 */
function permissionsOf(request: FastifyRequest): Set<string> | null {
  const raw = headerValue(request, 'x-finance-permissions')
  if (raw === null) return null
  return new Set(raw.split(',').map(part => part.trim()).filter(part => (PERMISSIONS as readonly string[]).includes(part)))
}

export function openApi() {
  const paths: Record<string, Record<string, unknown>> = {}
  for (const route of ROUTES) {
    const path = `${PREFIX}${route.path}`.replace(/:(\w+)/g, '{$1}')
    const params = [...route.path.matchAll(/:(\w+)/g)].map(match => ({ name: match[1], in: 'path', required: true, schema: { type: 'string' } }))
    const fields = (route.fields ?? '').split(/,\s*(?![^{[]*[}\]])/).filter(Boolean)
    if (route.method === 'GET') {
      for (const field of fields) {
        const name = field.replace(/[*(].*$/, '').trim()
        if (name && !params.some(p => p.name === name)) params.push({ name, in: 'query', required: field.includes('*'), schema: { type: 'string' } } as never)
      }
    }
    paths[path] = paths[path] ?? {}
    paths[path][route.method.toLowerCase()] = {
      summary: route.summary,
      'x-permission': route.permission,
      parameters: [
        ...params,
        { name: 'Idempotency-Key', in: 'header', required: false, schema: { type: 'string' } },
        { name: 'X-Finance-Origin', in: 'header', required: false, schema: { type: 'string', enum: ['ui', 'api', 'mcp'] } },
      ],
      ...(route.method !== 'GET'
        ? { requestBody: { required: false, content: { 'application/json': { schema: { type: 'object', description: `Campos: ${route.fields ?? 'nenhum'} (* obrigatório). Valores em reais como texto "1234.56"; percentuais como "12.5".` } } } } }
        : {}),
      responses: {
        200: { description: 'OK' },
        201: { description: 'Criado' },
        400: { description: 'Entrada inválida: { error, message, details.field }' },
        403: { description: 'Sem permissão' },
        404: { description: 'Não encontrado' },
        409: { description: 'Conflito: versão desatualizada, duplicado ou dinheiro contado duas vezes' },
        422: { description: 'Importação com problemas: nada gravado' },
      },
    }
  }
  return {
    openapi: '3.1.0',
    info: {
      title: 'ProsperfyFinance — gestão e planejamento',
      version: '3.0.0',
      description:
        'Camada gerencial sobre os dados do Meu Pluggy. Não faz PIX, transferência, pagamento nem investimento. Dinheiro em centavos no banco; na API, texto com duas casas ("1234.56").',
    },
    security: [{ bearer: [] }],
    components: { securitySchemes: { bearer: { type: 'http', scheme: 'bearer' } } },
    paths,
  }
}
