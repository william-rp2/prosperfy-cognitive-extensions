import Fastify from 'fastify'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { openFinanceDb, type FinanceDb } from '../finance/db.js'
import { registerPlanningRoutes } from '../routes/planning.js'
import type { Actor } from './common.js'
import { createPlanningServices, type PlanningServices } from './services.js'

// Every value here is made up. No real financial data in tests.
const now = '2026-12-01T12:00:00.000Z'
const ui: Actor = { origin: 'ui', actor: 'tester', operationId: 'op-test' }

let db: FinanceDb
let s: PlanningServices

beforeEach(() => {
  db = openFinanceDb(':memory:')
  s = createPlanningServices(db)
  db.prepare(`INSERT INTO financial_items (id, pluggy_item_id, status, created_at, updated_at) VALUES ('i', 'item-1', 'UPDATED', ?, ?)`).run(now, now)
  account('acc-bank', 'BANK', 'Conta Teste')
  account('acc-card', 'CREDIT', 'Cartao Teste')
})

afterEach(() => db.close())

function account(id: string, type: string, name: string) {
  db.prepare(
    `INSERT INTO financial_accounts (id, pluggy_account_id, pluggy_item_id, type, name, currency_code, balance_cents, created_at, updated_at)
     VALUES (?, ?, 'item-1', ?, ?, 'BRL', 100000, ?, ?)`,
  ).run(id, id, type, name, now, now)
}

function tx(input: { id: string; account?: string; amount: number; date: string; type?: 'DEBIT' | 'CREDIT'; description?: string; merchant?: string; raw?: unknown }) {
  db.prepare(
    `INSERT INTO financial_transactions (id, pluggy_transaction_id, pluggy_account_id, description, amount_cents, currency_code, date, type, merchant_original, created_at, updated_at, raw_data)
     VALUES (?, ?, ?, ?, ?, 'BRL', ?, ?, ?, ?, ?, ?)`,
  ).run(
    input.id,
    input.id,
    input.account ?? 'acc-bank',
    input.description ?? input.merchant ?? input.id,
    input.amount,
    input.date,
    input.type ?? 'DEBIT',
    input.merchant ?? null,
    now,
    now,
    input.raw ? JSON.stringify(input.raw) : null,
  )
}

function expenseCategory(path = 'Moradia > Aluguel') {
  return s.structure.ensureCategoryPath(path.split('>').map(part => part.trim()), { kind: 'expense' }, ui)
}

describe('structure', () => {
  it('keeps existing categories after the migration and allows the same name under different parents', () => {
    const before = db.prepare('SELECT count(*) AS n FROM financial_categories').get() as { n: number }
    expect(before.n).toBeGreaterThan(0)
    const a = s.structure.ensureCategoryPath(['Pessoal Teste', 'Assinaturas'], { kind: 'expense' }, ui)
    const b = s.structure.ensureCategoryPath(['Empresa Teste', 'Assinaturas'], { kind: 'expense' }, ui)
    expect(a.id).not.toBe(b.id)
    const again = s.structure.ensureCategoryPath(['Pessoal Teste', 'Assinaturas'], { kind: 'expense' }, ui)
    expect(again.id).toBe(a.id)
  })

  it('creates flexible areas, refuses cycles and archives without deleting', () => {
    const company = s.structure.createArea({ name: 'Empresa Ficticia', kind: 'company' }, ui)
    const project = s.structure.createArea({ name: 'Projeto X', kind: 'project', parentId: company.id }, ui)
    expect(() => s.structure.updateArea(company.id, { parentId: project.id }, ui)).toThrow()
    s.structure.archiveArea(project.id, {}, ui)
    expect(s.structure.listAreas(true).some(area => area.id === project.id && area.status === 'archived')).toBe(true)
    expect(s.structure.listAreas().some(area => area.id === project.id)).toBe(false)
  })
})

describe('ledger', () => {
  it('reclassifies and splits a bank transaction without changing it, and undo restores', () => {
    tx({ id: 't1', amount: -10000, date: '2027-01-05T10:00:00.000Z', merchant: 'LOJA FICTICIA' })
    const category = expenseCategory()
    const project = s.structure.createArea({ name: 'Projeto Y', kind: 'project', parentId: 'area_prosperfy' }, ui)
    const result = s.ledger.classify(
      'pluggy',
      't1',
      [
        { areaId: 'area_pessoal', categoryId: category.id, percent: '60' },
        { areaId: project.id, categoryId: category.id, percent: '40' },
      ],
      ui,
    )
    expect(result.pieces.map(piece => piece.amount).sort()).toEqual(['40.00', '60.00'])
    const raw = db.prepare('SELECT amount_cents, description FROM financial_transactions WHERE id = ?').get('t1') as { amount_cents: number; description: string }
    expect(raw).toEqual({ amount_cents: -10000, description: 'LOJA FICTICIA' })
    expect(() => s.ledger.classify('pluggy', 't1', [{ areaId: 'area_pessoal', percent: '50' }], ui)).toThrow()
    s.ledger.unclassify('pluggy', 't1', ui)
    expect(db.prepare('SELECT count(*) AS n FROM financial_tx_allocations').get()).toEqual({ n: 0 })
  })

  it('never counts a bill payment on top of the card purchases', () => {
    tx({ id: 'buy1', account: 'acc-card', amount: 30000, date: '2027-01-03T10:00:00.000Z', merchant: 'MERCADO TESTE' })
    tx({ id: 'buy2', account: 'acc-card', amount: 20000, date: '2027-01-04T10:00:00.000Z', merchant: 'POSTO TESTE' })
    tx({ id: 'pay', amount: -50000, date: '2027-01-10T10:00:00.000Z', description: 'PAGAMENTO DE FATURA' })
    const totals = s.overview.month({ month: '2027-01' }).totals
    expect(totals.expensesRealized).toBe('500.00')
    const cash = s.overview.cashOutflows({ from: '2027-01', to: '2027-01' }).months[0]
    expect(cash.billPayments).toBe('500.00')
  })
})

describe('budget', () => {
  it('generates recurring months without duplicating and keeps paid months when the recurrence changes', () => {
    const category = expenseCategory()
    const created = s.budget.createTemplate({ name: 'Aluguel teste', amount: '1500.00', periodicity: 'monthly', startMonth: '2027-01', dueDay: 10, categoryId: category.id, generateUntil: '2027-06' }, ui)
    expect(created.generated.length).toBe(6)
    s.budget.generateAll('2027-06', ui)
    expect(s.budget.listItems({ from: '2027-01', to: '2027-06' }).items.length).toBe(6)

    tx({ id: 'rent-jan', amount: -150000, date: '2027-01-10T10:00:00.000Z', description: 'ALUGUEL' })
    const jan = s.budget.listItems({ month: '2027-01' }).items[0]
    s.budget.matchTransaction(jan.id, { source: 'pluggy', transactionId: 'rent-jan' }, ui)
    expect(s.budget.getItem(jan.id).status).toBe('paid')

    s.budget.updateTemplate(created.template.id, { amount: '1600.00', fromMonth: '2027-01' }, ui)
    const items = s.budget.listItems({ from: '2027-01', to: '2027-06' }).items
    expect(items.find(item => item.month === '2027-01')!.planned).toBe('1500.00')
    expect(items.find(item => item.month === '2027-02')!.planned).toBe('1600.00')
  })

  it('edits one month only, and partial payments show as partially paid', () => {
    const created = s.budget.createTemplate({ name: 'Internet teste', amount: '200.00', periodicity: 'monthly', startMonth: '2027-01', generateUntil: '2027-03' }, ui)
    const feb = s.budget.listItems({ month: '2027-02' }).items[0]
    s.budget.updateItem(feb.id, { amount: '250.00' }, ui)
    s.budget.updateTemplate(created.template.id, { amount: '210.00', fromMonth: '2027-01' }, ui)
    expect(s.budget.getItem(feb.id).planned).toBe('250.00')

    tx({ id: 'net-part', amount: -10000, date: '2027-02-05T10:00:00.000Z', description: 'INTERNET' })
    s.budget.matchTransaction(feb.id, { source: 'pluggy', transactionId: 'net-part' }, ui)
    const item = s.budget.getItem(feb.id)
    expect(item.status).toBe('partially_paid')
    expect(item.remaining).toBe('150.00')
  })

  it('refuses to use the same transaction twice beyond its value', () => {
    const a = s.budget.createItem({ month: '2027-01', name: 'Item A', amount: '100.00' }, ui)
    const b = s.budget.createItem({ month: '2027-01', name: 'Item B', amount: '100.00' }, ui)
    tx({ id: 'one', amount: -10000, date: '2027-01-05T10:00:00.000Z' })
    s.budget.matchTransaction(a.id, { source: 'pluggy', transactionId: 'one' }, ui)
    expect(() => s.budget.matchTransaction(b.id, { source: 'pluggy', transactionId: 'one' }, ui)).toThrow()
  })

  it('tracks manual installments as contracted total, monthly installments and remaining', () => {
    s.budget.createTemplate({ name: 'Notebook teste', totalAmount: '3000.00', periodicity: 'installments', totalInstallments: 10, startMonth: '2027-01', cardLabel: 'Cartao fora do Pluggy' }, ui)
    const contracted = s.overview.contracted()
    expect(contracted.total).toBe('3000.00')
    expect(s.budget.listItems({ from: '2027-01', to: '2027-12' }).items.length).toBe(10)
  })
})

describe('income and funding', () => {
  function setup() {
    const income = s.income.createExpected({ month: '2027-01', name: 'Cliente teste', amount: '5000.00' }, ui)
    const proposal = s.income.createExpected({ month: '2027-01', name: 'Proposta teste', amount: '9000.00', status: 'proposal' }, ui)
    const rent = s.budget.createItem({ month: '2027-01', name: 'Aluguel', amount: '3000.00', priority: 'critical' }, ui)
    const gym = s.budget.createItem({ month: '2027-01', name: 'Academia', amount: '2500.00' }, ui)
    return { income, proposal, rent, gym }
  }

  it('does not treat proposals and goals as money', () => {
    const { proposal, rent } = setup()
    expect(() => s.funding.create({ expectedIncomeId: proposal.id, budgetItemId: rent.id, amount: '100.00' }, ui)).toThrow(/dinheiro|money|proposta/i)
    const totals = s.overview.month({ month: '2027-01' }).totals
    expect(totals.incomeExpected).toBe('5000.00')
    expect(totals.incomeNotMoneyYet).toBe('9000.00')
  })

  it('never commits the same money twice and reports uncovered expenses', () => {
    const { income, rent, gym } = setup()
    s.funding.create({ expectedIncomeId: income.id, budgetItemId: rent.id, amount: '3000.00' }, ui)
    expect(() => s.funding.create({ expectedIncomeId: income.id, budgetItemId: gym.id, amount: '2500.00' }, ui)).toThrow()
    s.funding.create({ expectedIncomeId: income.id, budgetItemId: gym.id, percent: '40' }, ui)
    expect(() => s.funding.create({ expectedIncomeId: income.id, budgetItemId: rent.id, amount: '1.00' }, ui)).toThrow()
    const unfunded = s.funding.unfunded('2027-01')
    expect(JSON.stringify(unfunded)).toContain('500.00')
  })

  it('shows coverage by expected income and by received income separately', () => {
    const { income, rent } = setup()
    s.funding.create({ expectedIncomeId: income.id, budgetItemId: rent.id, amount: '3000.00' }, ui)
    let coverage = s.funding.coverage('2027-01').totals
    expect(coverage.uncoveredByReceived).not.toBe(coverage.uncoveredByExpected)
    s.income.recordReceipt(income.id, { amount: '2000.00', receivedAt: '2027-01-05' }, ui)
    s.income.recordReceipt(income.id, { amount: '1000.00', receivedAt: '2027-01-08' }, ui)
    expect(s.income.requireExpected(income.id).id).toBe(income.id)
    const listed = s.income.listExpected({ month: '2027-01' }).incomes.find(row => row.id === income.id)!
    expect(listed.received).toBe('3000.00')
    expect(listed.status).toBe('partially_received')
    coverage = s.funding.coverage('2027-01').totals
    const item = s.funding.coverage('2027-01').expenses.find(row => row.budgetItemId === rent.id)!
    expect(item.coveredByReceived).toBe('3000.00')
    void coverage
  })

  it('reserves December income for January without counting it twice', () => {
    const dec = s.income.createExpected({ month: '2026-12', name: 'Recebimento dezembro', amount: '4000.00' }, ui)
    const janRent = s.budget.createItem({ month: '2027-01', name: 'Aluguel janeiro', amount: '3000.00' }, ui)
    s.funding.create({ expectedIncomeId: dec.id, budgetItemId: janRent.id, amount: '3000.00' }, ui)
    const december = s.overview.month({ month: '2026-12' }).totals
    expect(december.reservedForFutureMonths).toBe('3000.00')
    const available = s.funding.availableFunds({ month: '2026-12' }).totals
    expect(available.available).toBe('1000.00')
  })

  it('transfers a funding to another expense and keeps the history', () => {
    const { income, rent, gym } = setup()
    const first = s.funding.create({ expectedIncomeId: income.id, budgetItemId: rent.id, amount: '1000.00' }, ui)
    s.funding.transfer(first.id, { budgetItemId: gym.id }, ui)
    const history = s.funding.list({ month: '2027-01', includeHistory: true })
    const rows = JSON.stringify(history)
    expect(rows).toContain('transferred')
    const audit = s.overview.audit({ entity: 'funding_allocation' }).entries
    expect(audit.length).toBeGreaterThanOrEqual(2)
  })
})

describe('rules and review', () => {
  it('sends marketplace purchases to human review and accepts rule suggestions', () => {
    const category = expenseCategory('Software > Assinaturas')
    tx({ id: 'amz', account: 'acc-card', amount: 12000, date: '2027-01-05T10:00:00.000Z', merchant: 'AMAZON MARKETPLACE' })
    tx({ id: 'sw', account: 'acc-card', amount: 5000, date: '2027-01-06T10:00:00.000Z', merchant: 'SOFTWARE FICTICIO' })
    s.rules.createRule({ conditions: { merchantContains: 'SOFTWARE FICTICIO' }, suggestion: { categoryId: category.id } }, ui)
    s.rules.scan('2027-01')
    const review = s.rules.listReview({})
    expect(review.counts.mixed_merchant).toBe(1)
    const suggestion = review.items.find(item => item.kind === 'suggestion')!
    s.rules.resolve(suggestion.id, { action: 'accept' }, ui)
    expect(s.ledger.entry('pluggy', 'sw').pieces[0].categoryId).toBe(category.id)
    s.rules.scan('2027-01')
    expect(s.rules.listReview({ kind: 'suggestion' }).items.length).toBe(0)
  })

  it('flags duplicate charges', () => {
    tx({ id: 'd1', account: 'acc-card', amount: 9990, date: '2027-01-05T10:00:00.000Z', merchant: 'STREAMING TESTE' })
    tx({ id: 'd2', account: 'acc-card', amount: 9990, date: '2027-01-06T10:00:00.000Z', merchant: 'STREAMING TESTE' })
    s.rules.scan('2027-01')
    expect(s.rules.listReview({ kind: 'duplicate_charge' }).items.length).toBe(1)
  })
})

describe('goals, savings and barters', () => {
  it('break-even keeps the price of current clients and applies the new ticket only to new clients', () => {
    const result = s.goals.simulateBreakEven({
      currentClients: [{ monthlyRevenue: '500.00' }, { monthlyRevenue: '500.00' }],
      monthlyCosts: '3000.00',
      newClientTicket: '1000.00',
      desiredNetProfit: '1000.00',
    })
    expect(result.currentRevenue).toBe('1000.00')
    expect(result.breakEven!.newClients).toBe(2)
    expect(result.target!.newClients).toBe(3)
    expect(result.currentClientsKeepTheirPrice).toBe(true)
  })

  it('potential savings do not change the budget until confirmed', () => {
    const template = s.budget.createTemplate({ name: 'Plano celular teste', amount: '200.00', periodicity: 'monthly', startMonth: '2027-01', generateUntil: '2027-04' }, ui)
    const plan = s.goals.createSaving({ templateId: template.template.id, targetAmount: '120.00' }, ui)
    expect(s.budget.listItems({ month: '2027-03' }).items[0].planned).toBe('200.00')
    s.goals.updateSaving(plan.id, { status: 'confirmed', effectiveMonth: '2027-03' }, ui)
    expect(s.budget.listItems({ month: '2027-02' }).items[0].planned).toBe('200.00')
    expect(s.budget.listItems({ month: '2027-03' }).items[0].planned).toBe('120.00')
  })

  it('keeps barters out of cash', () => {
    s.goals.createBarter({ partner: 'Parceiro teste', description: 'Troca de servicos', monthlyValue: '800.00', status: 'active' }, ui)
    const list = s.goals.listBarters()
    expect(list.totals.countsAsCash).toBe(false)
    expect(s.overview.month({ month: '2027-01' }).totals.incomeExpected).toBe('0.00')
  })
})

describe('plan importer', () => {
  const plan = {
    importKey: 'plano-teste',
    areas: [{ key: 'emp', name: 'Empresa Importada', kind: 'company' }],
    categories: [{ key: 'alug', path: 'Moradia > Aluguel' }],
    expenses: [
      { key: 'aluguel', name: 'Aluguel', month: '2027-01', amount: '2000.00', category: 'alug', periodicity: 'monthly', generateUntil: '2027-03' },
      { key: 'ferramenta', name: 'Ferramenta', month: '2027-01', amount: '300.00', area: 'emp' },
    ],
    incomes: [{ key: 'cliente', name: 'Cliente', month: '2027-01', amount: '4000.00' }],
    fundings: [{ key: 'f1', income: 'cliente', expense: 'aluguel', amount: '2000.00' }],
  }

  it('simulates without writing, applies, and does not duplicate on a second run', () => {
    const dry = s.importer.run({ ...plan }, ui)
    expect(dry.issues).toEqual([])
    expect(dry.applied).toBe(false)
    expect(s.budget.listItems({ month: '2027-01' }).items.length).toBe(0)

    const applied = s.importer.run({ ...plan, dryRun: false }, ui)
    expect(applied.applied).toBe(true)
    expect(s.budget.listItems({ from: '2027-01', to: '2027-03' }).items.length).toBe(4)

    const again = s.importer.run({ ...plan, dryRun: false }, ui)
    expect(Object.keys(again.created)).toEqual([])
    expect(s.budget.listItems({ from: '2027-01', to: '2027-03' }).items.length).toBe(4)
  })

  it('reports inconsistencies and writes nothing', () => {
    expect(() =>
      s.importer.run({ importKey: 'ruim', dryRun: false, expenses: [{ key: 'x', name: 'Sem valor', month: '2027-01' }] }, ui),
    ).toThrow(/problema/)
    expect(s.budget.listItems({ month: '2027-01' }).items.length).toBe(0)
  })
})

describe('api', () => {
  async function app() {
    const server = Fastify()
    registerPlanningRoutes(server, db)
    await server.ready()
    return server
  }

  it('replays an idempotent request and refuses a stale version', async () => {
    const server = await app()
    const headers = { 'idempotency-key': 'k-1', 'x-finance-origin': 'mcp', 'x-finance-actor': 'agent' }
    const first = await server.inject({ method: 'POST', url: '/api/finance/v3/budget/items', headers, payload: { month: '2027-01', name: 'Item', amount: '10.00' } })
    expect(first.statusCode).toBe(201)
    const second = await server.inject({ method: 'POST', url: '/api/finance/v3/budget/items', headers, payload: { month: '2027-01', name: 'Item', amount: '10.00' } })
    expect(second.headers['idempotent-replay']).toBe('true')
    expect(s.budget.listItems({ month: '2027-01' }).items.length).toBe(1)
    const id = first.json().id
    const stale = await server.inject({ method: 'PATCH', url: `/api/finance/v3/budget/items/${id}`, payload: { amount: '20.00', expectedVersion: 99 } })
    expect(stale.statusCode).toBe(409)
    const audit = s.overview.audit({ origin: 'mcp' }).entries
    expect(audit[0].actor).toBe('agent')
    await server.close()
  })

  it('enforces permissions sent for agent identities and returns structured errors', async () => {
    const server = await app()
    const denied = await server.inject({ method: 'POST', url: '/api/finance/v3/budget/items', headers: { 'x-finance-permissions': 'read' }, payload: { month: '2027-01', name: 'X', amount: '1.00' } })
    expect(denied.statusCode).toBe(403)
    const bad = await server.inject({ method: 'POST', url: '/api/finance/v3/budget/items', payload: { month: '2027-13', name: 'X', amount: '1.00' } })
    expect(bad.statusCode).toBe(400)
    expect(bad.json().error).toBe('invalid_argument')
    const spec = await server.inject({ method: 'GET', url: '/api/finance/v3/openapi.json' })
    expect(Object.keys(spec.json().paths).length).toBeGreaterThan(40)
    await server.close()
  })
})
