import type { FinanceDb } from '../finance/db.js'
import type { BudgetService, ItemRow } from './budget.js'
import {
  type Actor,
  PlanningError,
  audit,
  checkVersion,
  has,
  inTransaction,
  invalid,
  money,
  newId,
  nowIso,
  oneOf,
  optionalInt,
  parseMoney,
  parsePercent,
  percent,
  requireMonth,
  requiredText,
  text,
} from './common.js'
import { type ExpectedRow, type IncomeService, PLANNABLE_INCOME } from './income.js'

interface AllocationRow {
  id: string
  expected_income_id: string
  budget_item_id: string
  mode: 'fixed' | 'percent'
  amount_cents: number | null
  share_bp: number | null
  priority: number
  status: 'active' | 'transferred' | 'cancelled'
  transferred_to_id: string | null
  notes: string | null
  version: number
  created_at: string
  updated_at: string
}

/**
 * Which money pays which expense. Many to many, fixed or percent, never
 * more than the income expects nor more than the expense plans.
 * Coverage is reported twice: counting expected income, and counting
 * only money already received.
 */
export class FundingService {
  constructor(
    private readonly db: FinanceDb,
    private readonly budget: BudgetService,
    private readonly income: IncomeService,
  ) {}

  list(filters: { expectedIncomeId?: string; budgetItemId?: string; month?: string; includeHistory?: boolean }) {
    const conditions: string[] = []
    const params: Record<string, unknown> = {}
    if (!filters.includeHistory) conditions.push(`f.status = 'active'`)
    if (filters.expectedIncomeId) {
      conditions.push('f.expected_income_id = @income')
      params.income = filters.expectedIncomeId
    }
    if (filters.budgetItemId) {
      conditions.push('f.budget_item_id = @item')
      params.item = filters.budgetItemId
    }
    if (filters.month) {
      conditions.push('(b.month = @month OR e.month = @month)')
      params.month = requireMonth(filters.month)
    }
    const rows = this.db
      .prepare(
        `SELECT f.* FROM financial_funding_allocations f
           JOIN financial_budget_items b ON b.id = f.budget_item_id
           JOIN financial_expected_incomes e ON e.id = f.expected_income_id
          ${conditions.length ? `WHERE ${conditions.join(' AND ')}` : ''}
          ORDER BY e.month, f.priority, f.created_at`,
      )
      .all(params) as AllocationRow[]
    const confirmed = this.confirmedPortions()
    return { allocations: rows.map(row => this.present(row, confirmed)) }
  }

  create(body: Record<string, unknown>, actor: Actor) {
    const incomeId = requiredText(body.expectedIncomeId, 'expectedIncomeId')
    const itemId = requiredText(body.budgetItemId, 'budgetItemId')
    const externalKey = text(body.externalKey, 'externalKey', 200)
    return inTransaction(this.db, () => {
      if (externalKey) {
        const existing = this.db.prepare('SELECT * FROM financial_funding_allocations WHERE external_key = ?').get(externalKey) as AllocationRow | undefined
        if (existing) return { ...this.present(existing, this.confirmedPortions()), deduplicated: true }
      }
      const income = this.income.requireExpected(incomeId)
      const item = this.budget.requireItem(itemId)
      const values = this.values(body)
      this.validate(income, item, values, null)
      const id = newId('fnd')
      const now = nowIso()
      this.db
        .prepare(
          `INSERT INTO financial_funding_allocations (id, expected_income_id, budget_item_id, mode, amount_cents, share_bp, priority, status, notes, external_key, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?)`,
        )
        .run(id, incomeId, itemId, values.mode, values.amount, values.bp, values.priority, values.notes, externalKey, now, now)
      const created = this.require(id)
      audit(this.db, actor, 'funding_allocation', id, 'create', null, created)
      return this.present(created, this.confirmedPortions())
    })
  }

  update(id: string, body: Record<string, unknown>, actor: Actor) {
    return inTransaction(this.db, () => {
      const before = this.require(id)
      if (before.status !== 'active') throw new PlanningError(409, 'allocation_not_active', 'Esta destinação já foi transferida ou cancelada.')
      checkVersion(before, body.expectedVersion, 'A destinação')
      const values = this.values({
        mode: before.mode,
        amount: before.mode === 'fixed' ? money(before.amount_cents) : undefined,
        percent: before.mode === 'percent' ? percent(before.share_bp) : undefined,
        priority: before.priority,
        notes: before.notes,
        ...body,
        ...(has(body, 'amount') ? { mode: 'fixed', percent: undefined } : {}),
        ...(has(body, 'percent') ? { mode: 'percent', amount: undefined } : {}),
      })
      this.validate(this.income.requireExpected(before.expected_income_id), this.budget.requireItem(before.budget_item_id), values, id)
      this.db
        .prepare(
          `UPDATE financial_funding_allocations SET mode = ?, amount_cents = ?, share_bp = ?, priority = ?, notes = ?, version = version + 1, updated_at = ? WHERE id = ?`,
        )
        .run(values.mode, values.amount, values.bp, values.priority, values.notes, nowIso(), id)
      const after = this.require(id)
      audit(this.db, actor, 'funding_allocation', id, 'update', before, after)
      return this.present(after, this.confirmedPortions())
    })
  }

  cancel(id: string, body: Record<string, unknown>, actor: Actor) {
    return inTransaction(this.db, () => {
      const before = this.require(id)
      if (before.status !== 'active') throw new PlanningError(409, 'allocation_not_active', 'Esta destinação já não está ativa.')
      checkVersion(before, body.expectedVersion, 'A destinação')
      this.db.prepare(`UPDATE financial_funding_allocations SET status = 'cancelled', version = version + 1, updated_at = ? WHERE id = ?`).run(nowIso(), id)
      const after = this.require(id)
      audit(this.db, actor, 'funding_allocation', id, 'cancel', before, after)
      return this.present(after, this.confirmedPortions())
    })
  }

  /** Moves the money to another expense. The old row stays as history, pointing to the new one. */
  transfer(id: string, body: Record<string, unknown>, actor: Actor) {
    const targetId = requiredText(body.budgetItemId, 'budgetItemId')
    return inTransaction(this.db, () => {
      const before = this.require(id)
      if (before.status !== 'active') throw new PlanningError(409, 'allocation_not_active', 'Esta destinação já não está ativa.')
      checkVersion(before, body.expectedVersion, 'A destinação')
      if (targetId === before.budget_item_id) throw invalid('budgetItemId', 'precisa ser outra despesa.')
      this.db.prepare(`UPDATE financial_funding_allocations SET status = 'transferred', updated_at = ? WHERE id = ?`).run(nowIso(), id)
      const created = this.create(
        {
          expectedIncomeId: before.expected_income_id,
          budgetItemId: targetId,
          ...(has(body, 'amount') ? { amount: body.amount } : has(body, 'percent') ? { percent: body.percent } : before.mode === 'fixed' ? { amount: money(before.amount_cents) } : { percent: percent(before.share_bp) }),
          priority: before.priority,
          notes: text(body.notes, 'notes', 500) ?? before.notes,
        },
        actor,
      )
      this.db.prepare(`UPDATE financial_funding_allocations SET transferred_to_id = ?, version = version + 1 WHERE id = ?`).run(created.id, id)
      audit(this.db, actor, 'funding_allocation', id, 'transfer', before, { transferredTo: created.id })
      return { from: this.present(this.require(id), this.confirmedPortions()), to: created }
    })
  }

  /** Money per income: expected, received, committed, free (by expected and by received). */
  availableFunds(filters: { month?: string; from?: string; to?: string; areaId?: string }) {
    const incomes = this.income.listExpected({ month: filters.month, from: filters.from, to: filters.to, areaId: filters.areaId }).incomes
    const confirmed = this.confirmedPortions()
    const rows = incomes.map(income => {
      const allocations = this.activeOf(income.id)
      const expected = cents(income.expected)
      const received = cents(income.received)
      const committed = allocations.reduce((sum, row) => sum + this.amountOf(row, expected), 0)
      const committedConfirmed = allocations.reduce((sum, row) => sum + (confirmed.get(row.id) ?? 0), 0)
      return {
        expectedIncomeId: income.id,
        name: income.name,
        month: income.month,
        status: income.status,
        countsAsMoney: income.countsAsMoney,
        expected: income.expected,
        received: income.received,
        committed: money(committed),
        available: money(income.countsAsMoney ? Math.max(expected - committed, 0) : 0),
        availableConfirmed: money(Math.max(received - committedConfirmed, 0)),
        committedNotYetReceived: money(Math.max(committed - received, 0)),
        insufficient: income.countsAsMoney && committed > received && income.status !== 'expected',
        allocations: allocations.length,
      }
    })
    const plannable = rows.filter(row => row.countsAsMoney)
    return {
      incomes: rows,
      totals: {
        expected: money(plannable.reduce((sum, row) => sum + cents(row.expected), 0)),
        received: money(rows.reduce((sum, row) => sum + cents(row.received), 0)),
        committed: money(plannable.reduce((sum, row) => sum + cents(row.committed), 0)),
        available: money(plannable.reduce((sum, row) => sum + cents(row.available), 0)),
        availableConfirmed: money(rows.reduce((sum, row) => sum + cents(row.availableConfirmed), 0)),
        notMoneyYet: money(rows.filter(row => !row.countsAsMoney && row.status !== 'cancelled').reduce((sum, row) => sum + cents(row.expected), 0)),
      },
    }
  }

  /** Expenses of the month that expected income does not fully cover. */
  unfunded(month: string, areaId?: string) {
    const items = this.budget.listItems({ month, areaId }).items.filter(item => item.status !== 'cancelled' && item.status !== 'paid')
    const list = items
      .map(item => ({ ...item, uncovered: item.unfunded }))
      .filter(item => cents(item.uncovered) > 0)
      .sort((a, b) => priorityRank(a.priority) - priorityRank(b.priority) || cents(b.uncovered) - cents(a.uncovered))
    return { month, items: list, totalUncovered: money(list.reduce((sum, item) => sum + cents(item.uncovered), 0)) }
  }

  /** For each expense: planned, covered by expected money, covered by received money, uncovered. */
  coverage(month: string, areaId?: string) {
    requireMonth(month)
    const confirmed = this.confirmedPortions()
    const items = this.budget.listItems({ month, areaId }).items.filter(item => item.status !== 'cancelled')
    const lines = items.map(item => {
      const rows = this.db
        .prepare(`SELECT f.*, e.expected_cents, e.name AS income_name, e.month AS income_month FROM financial_funding_allocations f JOIN financial_expected_incomes e ON e.id = f.expected_income_id WHERE f.budget_item_id = ? AND f.status = 'active'`)
        .all(item.id) as Array<AllocationRow & { expected_cents: number; income_name: string; income_month: string }>
      const planned = cents(item.planned)
      const byExpected = Math.min(rows.reduce((sum, row) => sum + this.amountOf(row, row.expected_cents), 0), planned)
      const byReceived = Math.min(rows.reduce((sum, row) => sum + (confirmed.get(row.id) ?? 0), 0), planned)
      return {
        budgetItemId: item.id,
        name: item.name,
        dueDate: item.dueDate,
        priority: item.priority,
        status: item.status,
        planned: item.planned,
        realized: item.realized,
        coveredByExpected: money(byExpected),
        coveredByReceived: money(byReceived),
        uncoveredByExpected: money(planned - byExpected),
        uncoveredByReceived: money(planned - byReceived),
        sources: rows.map(row => ({
          allocationId: row.id,
          expectedIncomeId: row.expected_income_id,
          income: row.income_name,
          incomeMonth: row.income_month,
          amount: money(this.amountOf(row, row.expected_cents)),
          confirmed: money(confirmed.get(row.id) ?? 0),
          mode: row.mode,
          percent: percent(row.share_bp),
        })),
      }
    })
    const sum = (key: keyof (typeof lines)[number]) => money(lines.reduce((acc, line) => acc + cents(line[key] as string), 0))
    return {
      month,
      expenses: lines,
      totals: {
        planned: sum('planned'),
        realized: sum('realized'),
        coveredByExpected: sum('coveredByExpected'),
        coveredByReceived: sum('coveredByReceived'),
        uncoveredByExpected: sum('uncoveredByExpected'),
        uncoveredByReceived: sum('uncoveredByReceived'),
      },
      funds: this.availableFunds({ month, areaId }).totals,
    }
  }

  // ---------------- internals ----------------

  require(id: string) {
    const row = this.db.prepare('SELECT * FROM financial_funding_allocations WHERE id = ?').get(id) as AllocationRow | undefined
    if (!row) throw new PlanningError(404, 'allocation_not_found', 'Destinação não encontrada.')
    return row
  }

  private activeOf(incomeId: string) {
    return this.db
      .prepare(`SELECT * FROM financial_funding_allocations WHERE expected_income_id = ? AND status = 'active' ORDER BY priority, created_at, id`)
      .all(incomeId) as AllocationRow[]
  }

  private amountOf(row: Pick<AllocationRow, 'mode' | 'amount_cents' | 'share_bp'>, expectedCents: number) {
    return row.mode === 'fixed' ? (row.amount_cents ?? 0) : Math.floor((expectedCents * (row.share_bp ?? 0)) / 10000)
  }

  /** Received money flows to allocations in priority order; the rest waits for more receipts. */
  private confirmedPortions() {
    const out = new Map<string, number>()
    const incomes = this.db
      .prepare(`SELECT DISTINCT expected_income_id AS id FROM financial_funding_allocations WHERE status = 'active'`)
      .all() as Array<{ id: string }>
    for (const { id } of incomes) {
      const income = this.income.requireExpected(id)
      let remaining = this.income.receivedOf(id)
      for (const row of this.activeOf(id)) {
        const amount = this.amountOf(row, income.expected_cents)
        const portion = Math.min(amount, Math.max(remaining, 0))
        out.set(row.id, portion)
        remaining -= portion
      }
    }
    return out
  }

  private values(body: Record<string, unknown>) {
    const hasAmount = body.amount !== undefined && body.amount !== null && body.amount !== ''
    const hasPercent = body.percent !== undefined && body.percent !== null && body.percent !== ''
    const mode = oneOf(body.mode, ['fixed', 'percent'] as const, 'mode', hasPercent && !hasAmount ? 'percent' : 'fixed')
    if (mode === 'fixed' && !hasAmount) throw invalid('amount', 'é obrigatório para destinação de valor fixo.')
    if (mode === 'percent' && !hasPercent) throw invalid('percent', 'é obrigatório para destinação percentual.')
    const amount = mode === 'fixed' ? parseMoney(body.amount, 'amount') : null
    if (amount !== null && amount <= 0) throw invalid('amount', 'precisa ser positivo.')
    return {
      mode,
      amount,
      bp: mode === 'percent' ? parsePercent(body.percent, 'percent') : null,
      priority: optionalInt(body.priority, 'priority', 1, 1000) ?? 100,
      notes: text(body.notes, 'notes', 500),
    }
  }

  private validate(income: ExpectedRow, item: ItemRow, values: { mode: string; amount: number | null; bp: number | null }, exceptId: string | null) {
    const status = this.income.effectiveStatus(income)
    if (!PLANNABLE_INCOME.has(status)) {
      throw new PlanningError(
        409,
        'income_not_money',
        `${income.name} está como ${status}: proposta, meta, negociação ou cancelada não é dinheiro disponível. Confirme a receita antes de destiná-la.`,
      )
    }
    if (item.status === 'cancelled') throw new PlanningError(409, 'budget_item_cancelled', 'A despesa está cancelada.')
    const share = values.mode === 'fixed' ? values.amount! : Math.floor((income.expected_cents * values.bp!) / 10000)
    const others = this.activeOf(income.id).filter(row => row.id !== exceptId)
    const committed = others.reduce((sum, row) => sum + this.amountOf(row, income.expected_cents), 0)
    if (committed + share > income.expected_cents) {
      throw new PlanningError(
        409,
        'income_overcommitted',
        `${income.name} prevê ${money(income.expected_cents)} e já tem ${money(committed)} destinados. Sobram ${money(Math.max(income.expected_cents - committed, 0))}.`,
        { available: money(Math.max(income.expected_cents - committed, 0)) },
      )
    }
    const funded = this.db
      .prepare(
        `SELECT f.mode, f.amount_cents, f.share_bp, e.expected_cents FROM financial_funding_allocations f JOIN financial_expected_incomes e ON e.id = f.expected_income_id
          WHERE f.budget_item_id = ? AND f.status = 'active' AND f.id <> ?`,
      )
      .all(item.id, exceptId ?? '') as Array<{ mode: 'fixed' | 'percent'; amount_cents: number | null; share_bp: number | null; expected_cents: number }>
    const alreadyFunded = funded.reduce((sum, row) => sum + this.amountOf(row, row.expected_cents), 0)
    if (alreadyFunded + share > item.planned_cents) {
      throw new PlanningError(
        409,
        'expense_overfunded',
        `${item.name} planeja ${money(item.planned_cents)} e já tem ${money(alreadyFunded)} de cobertura. Faltam ${money(Math.max(item.planned_cents - alreadyFunded, 0))}.`,
        { missing: money(Math.max(item.planned_cents - alreadyFunded, 0)) },
      )
    }
  }

  private present(row: AllocationRow, confirmed: Map<string, number>) {
    const income = this.income.requireExpected(row.expected_income_id)
    const item = this.budget.requireItem(row.budget_item_id)
    return {
      id: row.id,
      expectedIncomeId: row.expected_income_id,
      income: income.name,
      incomeMonth: income.month,
      budgetItemId: row.budget_item_id,
      expense: item.name,
      expenseMonth: item.month,
      mode: row.mode,
      amount: money(this.amountOf(row, income.expected_cents)),
      percent: percent(row.share_bp),
      confirmed: money(row.status === 'active' ? (confirmed.get(row.id) ?? 0) : 0),
      priority: row.priority,
      status: row.status,
      transferredToId: row.transferred_to_id,
      notes: row.notes,
      version: row.version,
      updatedAt: row.updated_at,
    }
  }
}

export function cents(value: string | null | undefined): number {
  if (!value) return 0
  const negative = value.startsWith('-')
  const [whole, fraction = '0'] = value.replace('-', '').split('.')
  const result = Number(whole) * 100 + Number((fraction + '00').slice(0, 2))
  return negative ? -result : result
}

function priorityRank(priority: string) {
  return { critical: 0, high: 1, normal: 2, low: 3 }[priority] ?? 4
}
