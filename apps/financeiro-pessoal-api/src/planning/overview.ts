import type { FinanceDb } from '../finance/db.js'
import type { BudgetService } from './budget.js'
import { addMonths, money, monthsBetween, requireMonth, today } from './common.js'
import { type FundingService, cents } from './funding.js'
import type { GoalsService } from './goals.js'
import type { IncomeService } from './income.js'
import { type LedgerEntry, type LedgerService, merchantKey } from './ledger.js'
import type { StructureService } from './structure.js'

export class OverviewService {
  constructor(
    private readonly db: FinanceDb,
    private readonly structure: StructureService,
    private readonly ledger: LedgerService,
    private readonly budget: BudgetService,
    private readonly income: IncomeService,
    private readonly funding: FundingService,
    private readonly goals: GoalsService,
  ) {}

  /** Realized money of a month, by area subtree: pieces outside the area are left out. */
  realized(month: string, areaId?: string) {
    const areas = areaId ? new Set(this.structure.areaSubtree(areaId)) : null
    let expenses = 0
    let income = 0
    const byCategory = new Map<string, number>()
    let unclassified = 0
    for (const entry of this.ledger.entries({ month })) {
      if (entry.flow === 'ignored') continue
      for (const piece of entry.pieces) {
        if (areas && !(piece.areaId && areas.has(piece.areaId))) continue
        const signed = entry.flow === 'refund' ? -Math.abs(piece.amountCents) : piece.amountCents
        if (entry.flow === 'income') income += signed
        else {
          expenses += signed
          const key = piece.categoryId ?? '__none__'
          byCategory.set(key, (byCategory.get(key) ?? 0) + signed)
          if (!piece.categoryId) unclassified += signed
        }
      }
    }
    return { expenses, income, byCategory, unclassified }
  }

  month(filters: { month: string; areaId?: string }) {
    const month = requireMonth(filters.month)
    const areaId = filters.areaId
    if (areaId) this.structure.requireArea(areaId, { active: false })
    const realized = this.realized(month, areaId)
    const items = this.budget.listItems({ month, areaId }).items.filter(item => item.status !== 'cancelled')
    const incomes = this.income.listExpected({ month, areaId }).incomes.filter(row => row.status !== 'cancelled')
    const funds = this.funding.availableFunds({ month, areaId }).totals
    const coverage = this.funding.coverage(month, areaId).totals

    const planned = items.reduce((sum, item) => sum + cents(item.planned), 0)
    const paidAgainstBudget = items.reduce((sum, item) => sum + cents(item.realized), 0)
    const expectedMoney = incomes.filter(row => row.countsAsMoney).reduce((sum, row) => sum + cents(row.expected), 0)
    const receivedPlanned = incomes.reduce((sum, row) => sum + cents(row.received), 0)
    const notMoney = incomes.filter(row => !row.countsAsMoney).reduce((sum, row) => sum + cents(row.expected), 0)

    // Money of this month or earlier reserved for later months' expenses.
    const reserved = (
      this.db
        .prepare(
          `SELECT f.mode, f.amount_cents, f.share_bp, e.expected_cents FROM financial_funding_allocations f
             JOIN financial_expected_incomes e ON e.id = f.expected_income_id
             JOIN financial_budget_items b ON b.id = f.budget_item_id
            WHERE f.status = 'active' AND e.month <= ? AND b.month > ?`,
        )
        .all(month, month) as Array<{ mode: string; amount_cents: number | null; share_bp: number | null; expected_cents: number }>
    ).reduce((sum, row) => sum + (row.mode === 'fixed' ? (row.amount_cents ?? 0) : Math.floor((row.expected_cents * (row.share_bp ?? 0)) / 10000)), 0)

    const confirmedResult = receivedPlanned - planned
    const projectedResult = expectedMoney - planned
    const upcoming = items
      .filter(item => item.dueDate && item.status !== 'paid' && item.dueDate >= today() && item.dueDate <= plusDays(today(), 10))
      .map(item => ({ id: item.id, name: item.name, dueDate: item.dueDate, remaining: item.remaining, status: item.status }))
    const unfunded = items.filter(item => cents(item.unfunded) > 0 && item.status !== 'paid')

    const alerts: Array<{ level: 'info' | 'warning' | 'critical'; code: string; message: string }> = []
    const overdue = items.filter(item => item.status === 'overdue')
    if (overdue.length) alerts.push({ level: 'critical', code: 'overdue', message: `${overdue.length} conta(s) vencida(s) sem pagamento identificado.` })
    if (unfunded.length) alerts.push({ level: 'warning', code: 'unfunded', message: `${unfunded.length} despesa(s) sem cobertura financeira (${money(unfunded.reduce((s, i) => s + cents(i.unfunded), 0))}).` })
    if (confirmedResult < 0) alerts.push({ level: 'warning', code: 'deficit_confirmed', message: `Com o dinheiro já recebido, faltam ${money(-confirmedResult)} para o planejado.` })
    if (projectedResult < 0) alerts.push({ level: 'critical', code: 'deficit_projected', message: `Mesmo com as receitas previstas, o mês fecha em ${money(projectedResult)}.` })
    if (notMoney > 0) alerts.push({ level: 'info', code: 'not_money', message: `${money(notMoney)} em propostas, metas ou negociações não entram no saldo.` })
    if (realized.unclassified > 0) alerts.push({ level: 'info', code: 'unclassified', message: `${money(realized.unclassified)} em gastos sem categoria.` })

    const categoryLines = new Map<string, { planned: number; realized: number }>()
    for (const item of items) {
      const key = item.category?.id ?? '__none__'
      const line = categoryLines.get(key) ?? { planned: 0, realized: 0 }
      line.planned += cents(item.planned)
      categoryLines.set(key, line)
    }
    for (const [key, value] of realized.byCategory) {
      const line = categoryLines.get(key) ?? { planned: 0, realized: 0 }
      line.realized += value
      categoryLines.set(key, line)
    }

    return {
      month,
      area: areaId ? this.structure.areaRef(areaId) : null,
      bank: this.bankBalances(),
      totals: {
        incomeReceived: money(realized.income),
        incomeExpected: money(expectedMoney),
        incomeReceivedAgainstPlan: money(receivedPlanned),
        incomeNotMoneyYet: money(notMoney),
        expensesPlanned: money(planned),
        expensesRealized: money(realized.expenses),
        expensesPaidAgainstBudget: money(paidAgainstBudget),
        netResultRealized: money(realized.income - realized.expenses),
        resultConfirmed: money(confirmedResult),
        resultProjected: money(projectedResult),
        /** True when only expected (not received) income makes the month positive. */
        surplusDependsOnUnconfirmedIncome: projectedResult >= 0 && confirmedResult < 0,
        reservedForFutureMonths: money(reserved),
        managerialAvailable: funds.availableConfirmed,
        managerialAvailableIncludingExpected: funds.available,
        uncoveredByExpected: coverage.uncoveredByExpected,
        uncoveredByReceived: coverage.uncoveredByReceived,
      },
      byCategory: [...categoryLines.entries()]
        .map(([id, line]) => ({
          category: id === '__none__' ? null : this.structure.categoryRef(id),
          planned: money(line.planned),
          realized: money(line.realized),
          difference: money(line.planned - line.realized),
        }))
        .sort((a, b) => cents(b.realized) + cents(b.planned) - (cents(a.realized) + cents(a.planned))),
      upcoming,
      unfunded: unfunded.map(item => ({ id: item.id, name: item.name, unfunded: item.unfunded, priority: item.priority, dueDate: item.dueDate })),
      alerts,
      goals: this.goals.list({ status: 'active', areaId }).goals.map(goal => ({ id: goal.id, name: goal.name, progressPercent: goal.progressPercent, target: goal.target, current: goal.current, deadline: goal.deadline })),
    }
  }

  /** Planned vs realized per month over a range, per category and in total. */
  budgetVsActual(filters: { from: string; to: string; areaId?: string; categoryId?: string }) {
    const from = requireMonth(filters.from, 'from')
    const to = requireMonth(filters.to, 'to')
    const months = monthsBetween(from, to)
    if (months.length > 36) throw new Error('Período de no máximo 36 meses.')
    const categories = filters.categoryId ? new Set(this.structure.categorySubtree(filters.categoryId)) : null
    const rows = months.map(month => {
      const items = this.budget.listItems({ month, areaId: filters.areaId }).items.filter(item => item.status !== 'cancelled' && (!categories || (item.category && categories.has(item.category.id))))
      const realized = this.realized(month, filters.areaId)
      let realizedTotal = 0
      for (const [key, value] of realized.byCategory) if (!categories || categories.has(key)) realizedTotal += value
      const planned = items.reduce((sum, item) => sum + cents(item.planned), 0)
      return { month, planned: money(planned), realized: money(realizedTotal), difference: money(planned - realizedTotal), percentUsed: planned ? Math.round((realizedTotal / planned) * 100) : null }
    })
    const planned = rows.reduce((sum, row) => sum + cents(row.planned), 0)
    const realized = rows.reduce((sum, row) => sum + cents(row.realized), 0)
    return { from, to, months: rows, total: { planned: money(planned), realized: money(realized), difference: money(planned - realized) } }
  }

  /** Company or project view. */
  business(filters: { areaId: string; month: string; months?: number }) {
    const area = this.structure.requireArea(filters.areaId, { active: false })
    const month = requireMonth(filters.month)
    const span = Math.min(Math.max(filters.months ?? 6, 1), 24)
    const history = monthsBetween(addMonths(month, -(span - 1)), month).map(m => {
      const realized = this.realized(m, area.id)
      return { month: m, revenue: money(realized.income), costs: money(realized.expenses), netProfit: money(realized.income - realized.expenses) }
    })
    const current = this.month({ month, areaId: area.id })
    const installmentsAhead = this.installmentProjection({ areaId: area.id, months: 12 }).months
    const contracted = this.contracted({ areaId: area.id })
    const revenue = cents(current.totals.incomeReceived)
    const costs = cents(current.totals.expensesRealized)
    const plannedCosts = cents(current.totals.expensesPlanned)
    const clients = this.income.listSources({ areaId: area.id }).sources.filter(source => source.status === 'active' && ['client', 'advertiser'].includes(source.kind))
    const avgTicket = clients.length ? Math.round(clients.reduce((sum, source) => sum + cents(source.expected), 0) / clients.length) : 0
    const gap = Math.max(plannedCosts - cents(current.totals.incomeExpected), 0)
    return {
      area: this.structure.areaRef(area.id),
      month,
      revenueReceived: current.totals.incomeReceived,
      revenueExpected: current.totals.incomeExpected,
      operationalCosts: current.totals.expensesRealized,
      plannedCosts: current.totals.expensesPlanned,
      netProfit: money(revenue - costs),
      breakEvenRevenue: money(plannedCosts),
      revenueGapToBreakEven: money(gap),
      activeClients: clients.length,
      averageTicket: money(avgTicket),
      newClientsToBreakEven: gap > 0 && avgTicket > 0 ? Math.ceil(gap / avgTicket) : 0,
      futureInstallments: installmentsAhead,
      contractedInvestment: contracted.total,
      history,
      alerts: current.alerts,
    }
  }

  // ---------------- cards: three different views ----------------

  /** 1. What was bought in installments: whole purchase value, once. */
  contracted(filters: { areaId?: string } = {}) {
    const areas = filters.areaId ? new Set(this.structure.areaSubtree(filters.areaId)) : null
    const groups = new Map<string, { entry: LedgerEntry; seen: number }>()
    for (const entry of this.ledger.entries({ from: `${addMonths(today().slice(0, 7), -24)}-01` })) {
      if (entry.flow !== 'expense' || !entry.totalInstallments) continue
      if (areas && !entry.pieces.some(piece => piece.areaId && areas.has(piece.areaId))) continue
      const key = [entry.accountId, merchantKey(entry), entry.totalInstallments, entry.purchaseDate ?? ''].join('|')
      const current = groups.get(key)
      if (!current || (entry.installmentNumber ?? 0) > (current.entry.installmentNumber ?? 0)) groups.set(key, { entry, seen: Math.max(current?.seen ?? 0, entry.installmentNumber ?? 0) })
    }
    const purchases = [...groups.values()].map(({ entry }) => {
      const installmentValue = Math.abs(entry.amountCents)
      const total = entry.purchaseAmountCents ?? installmentValue * (entry.totalInstallments ?? 1)
      const remaining = Math.max((entry.totalInstallments ?? 0) - (entry.installmentNumber ?? 0), 0)
      return {
        source: 'bank',
        description: entry.merchant ?? entry.description,
        account: entry.accountName,
        purchaseDate: entry.purchaseDate,
        total: money(total),
        totalFromBank: entry.purchaseAmountCents !== null,
        installments: entry.totalInstallments,
        lastSeenInstallment: entry.installmentNumber,
        remainingInstallments: remaining,
        installmentValue: money(installmentValue),
        remainingValue: money(remaining * installmentValue),
        areas: entry.pieces.map(piece => this.structure.areaRef(piece.areaId)),
        category: this.structure.categoryRef(entry.pieces[0]?.categoryId ?? null),
      }
    })
    const manual = this.budget
      .listTemplates({ areaId: filters.areaId })
      .templates.filter(template => template.periodicity === 'installments' && template.status !== 'cancelled')
      .map(template => {
        const items = this.budget.listItems({}).items.filter(item => item.templateId === template.id)
        const paid = items.filter(item => item.status === 'paid').length
        return {
          source: 'manual',
          description: template.name,
          account: template.cardLabel ?? template.paymentMethod,
          purchaseDate: null,
          total: template.totalContracted,
          totalFromBank: false,
          installments: template.totalInstallments,
          lastSeenInstallment: paid,
          remainingInstallments: (template.totalInstallments ?? 0) - paid,
          installmentValue: template.amount,
          remainingValue: money(((template.totalInstallments ?? 0) - paid) * cents(template.amount)),
          areas: [template.area],
          category: template.category,
        }
      })
    const all = [...purchases, ...manual]
    return {
      purchases: all,
      total: money(all.reduce((sum, row) => sum + cents(row.total), 0)),
      remaining: money(all.reduce((sum, row) => sum + cents(row.remainingValue), 0)),
      note: 'Quando o banco não informa o total da compra, o total é a parcela vezes o número de parcelas.',
    }
  }

  /** 2. Installments and planned expenses that fall in each future month. */
  installmentProjection(filters: { areaId?: string; months?: number }) {
    const span = Math.min(Math.max(filters.months ?? 12, 1), 36)
    const start = today().slice(0, 7)
    const areas = filters.areaId ? new Set(this.structure.areaSubtree(filters.areaId)) : null
    const months = new Map<string, { bank: number; manual: number }>()
    for (const m of monthsBetween(start, addMonths(start, span - 1))) months.set(m, { bank: 0, manual: 0 })
    const contracted = this.contracted({ areaId: filters.areaId })
    void contracted
    const groups = new Map<string, LedgerEntry>()
    for (const entry of this.ledger.entries({ from: `${addMonths(start, -24)}-01` })) {
      if (entry.flow !== 'expense' || !entry.totalInstallments) continue
      if (areas && !entry.pieces.some(piece => piece.areaId && areas.has(piece.areaId))) continue
      const key = [entry.accountId, merchantKey(entry), entry.totalInstallments, entry.purchaseDate ?? ''].join('|')
      const current = groups.get(key)
      if (!current || (entry.installmentNumber ?? 0) > (current.installmentNumber ?? 0)) groups.set(key, entry)
    }
    for (const entry of groups.values()) {
      for (let n = (entry.installmentNumber ?? 0) + 1; n <= (entry.totalInstallments ?? 0); n += 1) {
        const m = addMonths(entry.month, n - (entry.installmentNumber ?? 0))
        const bucket = months.get(m)
        if (bucket) bucket.bank += Math.abs(entry.amountCents)
      }
    }
    for (const item of this.budget.listItems({ from: start, to: addMonths(start, span - 1), areaId: filters.areaId }).items) {
      if (!item.installment || item.status === 'cancelled' || item.status === 'paid') continue
      const bucket = months.get(item.month)
      if (bucket) bucket.manual += cents(item.remaining)
    }
    return {
      months: [...months.entries()].map(([month, value]) => ({ month, bankInstallments: money(value.bank), manualInstallments: money(value.manual), total: money(value.bank + value.manual) })),
    }
  }

  /** 3. Money that actually left the bank accounts, per month. Card purchases count when the bill is paid. */
  cashOutflows(filters: { from: string; to: string }) {
    const from = requireMonth(filters.from, 'from')
    const to = requireMonth(filters.to, 'to')
    const out = new Map<string, { billPayments: number; otherDebits: number }>()
    for (const m of monthsBetween(from, to)) out.set(m, { billPayments: 0, otherDebits: 0 })
    for (const entry of this.ledger.entries({ from: `${from}-01`, to: `${to}-31` })) {
      if (entry.accountType !== 'BANK') continue
      const bucket = out.get(entry.month)
      if (!bucket) continue
      if (entry.flow === 'ignored' && entry.ignoredReason === 'pagamento de fatura') bucket.billPayments += Math.abs(entry.amountCents)
      else if (entry.flow === 'expense') bucket.otherDebits += Math.abs(entry.amountCents)
    }
    return {
      months: [...out.entries()].map(([month, value]) => ({ month, billPayments: money(value.billPayments), otherDebits: money(value.otherDebits), total: money(value.billPayments + value.otherDebits) })),
      note: 'Pagamento de fatura aparece aqui como saída de caixa e não é somado de novo às compras do cartão.',
    }
  }

  audit(filters: { entity?: string; entityId?: string; origin?: string; from?: string; limit?: number }) {
    const conditions: string[] = []
    const params: Record<string, unknown> = { limit: Math.min(Math.max(filters.limit ?? 100, 1), 500) }
    if (filters.entity) {
      conditions.push('entity = @entity')
      params.entity = filters.entity
    }
    if (filters.entityId) {
      conditions.push('entity_id = @entityId')
      params.entityId = filters.entityId
    }
    if (filters.origin) {
      conditions.push('origin = @origin')
      params.origin = filters.origin
    }
    if (filters.from) {
      conditions.push('created_at >= @from')
      params.from = filters.from
    }
    const rows = this.db
      .prepare(`SELECT * FROM financial_audit_log ${conditions.length ? `WHERE ${conditions.join(' AND ')}` : ''} ORDER BY created_at DESC, rowid DESC LIMIT @limit`)
      .all(params) as Array<Record<string, any>>
    return {
      entries: rows.map(row => ({
        id: row.id,
        operationId: row.operation_id,
        origin: row.origin,
        actor: row.actor,
        entity: row.entity,
        entityId: row.entity_id,
        action: row.action,
        before: row.before_json ? JSON.parse(row.before_json) : null,
        after: row.after_json ? JSON.parse(row.after_json) : null,
        at: row.created_at,
      })),
    }
  }

  private bankBalances() {
    const rows = this.db
      .prepare(`SELECT type, coalesce(currency_code, 'BRL') AS currency, sum(coalesce(balance_cents, 0)) AS total, count(*) AS n FROM financial_accounts GROUP BY type, currency`)
      .all() as Array<{ type: string | null; currency: string; total: number; n: number }>
    const lastSync = this.db.prepare(`SELECT max(last_synced_at) AS at FROM financial_accounts`).get() as { at: string | null }
    return {
      accounts: rows.filter(row => row.type !== 'CREDIT').map(row => ({ type: row.type, currency: row.currency, balance: money(row.total), accounts: row.n })),
      creditCardsOpen: rows.filter(row => row.type === 'CREDIT').map(row => ({ currency: row.currency, balance: money(row.total), cards: row.n })),
      lastSync: lastSync.at,
      note: 'Saldo bancário é o que está nas contas. Saldo gerencial desconta o que já está destinado a contas.',
    }
  }
}

function plusDays(date: string, days: number) {
  const value = new Date(`${date}T00:00:00Z`)
  value.setUTCDate(value.getUTCDate() + days)
  return value.toISOString().slice(0, 10)
}
