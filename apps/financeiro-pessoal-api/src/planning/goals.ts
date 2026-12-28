import type { FinanceDb } from '../finance/db.js'
import type { BudgetService } from './budget.js'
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
  optionalDate,
  optionalInt,
  optionalMonth,
  optionalMoney,
  parseMoney,
  parsePercent,
  percent,
  requireMonth,
  requiredText,
  text,
  today,
} from './common.js'
import { cents } from './funding.js'
import type { StructureService } from './structure.js'

/** Live value a goal can follow instead of a number typed by hand. */
export interface GoalLink {
  type: 'net_result' | 'income_received' | 'expense_total' | 'manual'
  areaId?: string
  categoryId?: string
  from?: string
  to?: string
}

export interface BreakEvenInput {
  /** Each current client keeps its own price. */
  currentClients?: Array<{ name?: string; monthlyRevenue: unknown }>
  currentRevenue?: unknown
  monthlyCosts?: unknown
  /** Take costs from the planned budget of an area and month instead. */
  costsFromBudget?: { areaId: string; month: string }
  desiredNetProfit?: unknown
  newClientTicket: unknown
  taxPercent?: unknown
  variableCostPerClient?: unknown
}

type Overview = (filters: { month: string; areaId?: string }) => { totals: Record<string, string | boolean | null> }

export class GoalsService {
  private overview: Overview | null = null

  constructor(
    private readonly db: FinanceDb,
    private readonly structure: StructureService,
    private readonly budget: BudgetService,
  ) {}

  /** Wired after construction to avoid a cycle with the overview service. */
  useOverview(overview: Overview) {
    this.overview = overview
  }

  // ---------------- goals ----------------

  list(filters: { status?: string; areaId?: string; kind?: string } = {}) {
    let rows = this.db.prepare('SELECT * FROM financial_goals ORDER BY deadline IS NULL, deadline, name').all() as Array<Record<string, any>>
    if (filters.status) rows = rows.filter(row => row.status === filters.status)
    if (filters.kind) rows = rows.filter(row => row.kind === filters.kind)
    if (filters.areaId) {
      const areas = new Set(this.structure.areaSubtree(filters.areaId))
      rows = rows.filter(row => row.area_id && areas.has(row.area_id))
    }
    return { goals: rows.map(row => this.present(row)) }
  }

  require(id: string) {
    const row = this.db.prepare('SELECT * FROM financial_goals WHERE id = ?').get(id) as Record<string, any> | undefined
    if (!row) throw new PlanningError(404, 'goal_not_found', 'Meta não encontrada.')
    return row
  }

  create(body: Record<string, unknown>, actor: Actor) {
    const values = this.values(body)
    const id = newId('gol')
    const now = nowIso()
    return inTransaction(this.db, () => {
      this.db
        .prepare(
          `INSERT INTO financial_goals (id, name, area_id, kind, metric, target_value, current_value, direction, baseline_value, deadline, status, owner, links, scenario, notes, created_at, updated_at)
           VALUES (@id, @name, @area_id, @kind, @metric, @target_value, @current_value, @direction, @baseline_value, @deadline, @status, @owner, @links, @scenario, @notes, @now, @now)`,
        )
        .run({ ...values, id, now })
      const created = this.require(id)
      audit(this.db, actor, 'goal', id, 'create', null, created)
      return this.present(created)
    })
  }

  update(id: string, body: Record<string, unknown>, actor: Actor) {
    return inTransaction(this.db, () => {
      const before = this.require(id)
      checkVersion(before as { version: number }, body.expectedVersion, 'A meta')
      const values = this.values({ ...this.body(before), ...body })
      this.db
        .prepare(
          `UPDATE financial_goals SET name = @name, area_id = @area_id, kind = @kind, metric = @metric, target_value = @target_value,
             current_value = @current_value, direction = @direction, baseline_value = @baseline_value, deadline = @deadline, status = @status,
             owner = @owner, links = @links, scenario = @scenario, notes = @notes, version = version + 1, updated_at = @now
           WHERE id = @id`,
        )
        .run({ ...values, id, now: nowIso() })
      const after = this.require(id)
      audit(this.db, actor, 'goal', id, 'update', before, after)
      return this.present(after)
    })
  }

  present(row: Record<string, any>) {
    const link = row.links ? (JSON.parse(row.links) as GoalLink) : null
    const live = link && link.type !== 'manual' ? this.liveValue(link) : null
    const current = live ?? row.current_value
    const target = row.target_value
    const baseline = row.baseline_value
    let progress: number | null = null
    if (row.direction === 'decrease' && baseline !== null && baseline !== undefined && baseline !== target) {
      progress = Math.max(0, Math.min(100, Math.round(((baseline - current) / (baseline - target)) * 100)))
    } else if (row.direction === 'increase' && target) {
      progress = Math.max(0, Math.min(100, Math.round((current / target) * 100)))
    }
    const format = (value: number | null) => (value === null || value === undefined ? null : row.metric === 'amount' ? money(value) : String(value))
    const scenario = row.scenario ? JSON.parse(row.scenario) : null
    let simulation: unknown = null
    if (scenario) {
      try {
        simulation = this.simulateBreakEven(scenario)
      } catch (error) {
        simulation = { error: error instanceof Error ? error.message : String(error) }
      }
    }
    const achieved = row.direction === 'decrease' ? current <= target : current >= target
    return {
      id: row.id,
      name: row.name,
      area: this.structure.areaRef(row.area_id),
      kind: row.kind,
      metric: row.metric,
      direction: row.direction,
      target: format(target),
      current: format(current),
      baseline: format(baseline),
      remaining: format(row.direction === 'decrease' ? Math.max(current - target, 0) : Math.max(target - current, 0)),
      progressPercent: progress,
      achieved,
      liveValue: live !== null,
      link,
      deadline: row.deadline,
      overdue: Boolean(row.deadline && row.deadline < today() && !achieved && row.status === 'active'),
      status: row.status,
      owner: row.owner,
      notes: row.notes,
      simulation,
      version: row.version,
      updatedAt: row.updated_at,
    }
  }

  // ---------------- break-even and commercial simulation ----------------

  /**
   * How many new clients at the new ticket are needed. Current clients keep
   * their prices: the new ticket never reprices them.
   */
  simulateBreakEven(input: BreakEvenInput) {
    if (!input || typeof input !== 'object') throw invalid('scenario', 'é obrigatório.')
    const clients = Array.isArray(input.currentClients) ? input.currentClients : []
    const clientRevenues = clients.map((client, index) => parseMoney(client.monthlyRevenue, `currentClients[${index}].monthlyRevenue`))
    const currentRevenue = clients.length ? clientRevenues.reduce((a, b) => a + b, 0) : (optionalMoney(input.currentRevenue, 'currentRevenue') ?? 0)
    let costs: number
    let costsSource = 'informado'
    if (input.costsFromBudget) {
      const month = requireMonth(input.costsFromBudget.month, 'costsFromBudget.month')
      const areaId = requiredText(input.costsFromBudget.areaId, 'costsFromBudget.areaId')
      this.structure.requireArea(areaId)
      costs = this.budget
        .listItems({ month, areaId })
        .items.filter(item => item.status !== 'cancelled')
        .reduce((sum, item) => sum + cents(item.planned), 0)
      costsSource = `orçamento de ${this.structure.areaPath(areaId)} em ${month}`
    } else {
      costs = parseMoney(input.monthlyCosts ?? '0', 'monthlyCosts')
    }
    const profit = optionalMoney(input.desiredNetProfit, 'desiredNetProfit') ?? 0
    const ticket = parseMoney(input.newClientTicket, 'newClientTicket')
    if (ticket <= 0) throw invalid('newClientTicket', 'precisa ser positivo.')
    const taxBp = input.taxPercent !== undefined && input.taxPercent !== '' && input.taxPercent !== null ? parsePercentAllowZero(input.taxPercent) : 0
    const variable = optionalMoney(input.variableCostPerClient, 'variableCostPerClient') ?? 0
    const keep = (10000 - taxBp) / 10000
    const currentCount = clients.length
    const currentMargin = currentRevenue * keep - variable * currentCount
    const perNew = ticket * keep - variable
    const needed = (target: number) => {
      const gap = target + costs - currentMargin
      if (gap <= 0) return 0
      if (perNew <= 0) return null
      return Math.ceil(gap / perNew - 1e-9)
    }
    const forProfit = needed(profit)
    const forBreakEven = needed(0)
    const result = (count: number | null) => {
      if (count === null) return null
      const revenue = currentRevenue + count * ticket
      const net = Math.round(revenue * keep - variable * (currentCount + count) - costs)
      return { newClients: count, totalClients: currentCount + count, revenue: money(revenue), netProfit: money(net) }
    }
    return {
      currentClients: currentCount,
      currentRevenue: money(currentRevenue),
      currentClientsKeepTheirPrice: true,
      monthlyCosts: money(costs),
      costsSource,
      taxPercent: percent(taxBp),
      variableCostPerClient: money(variable),
      newClientTicket: money(ticket),
      currentNetResult: money(Math.round(currentMargin - costs)),
      desiredNetProfit: money(profit),
      breakEven: result(forBreakEven),
      target: result(forProfit),
      feasible: forProfit !== null,
      note: forProfit === null ? 'Com esse ticket, imposto e custo variável, cada novo cliente não cobre o próprio custo.' : null,
    }
  }

  // ---------------- savings plans ----------------

  listSavings(filters: { status?: string; areaId?: string } = {}) {
    let rows = this.db.prepare('SELECT * FROM financial_savings_plans ORDER BY created_at DESC').all() as Array<Record<string, any>>
    if (filters.status) rows = rows.filter(row => row.status === filters.status)
    if (filters.areaId) {
      const areas = new Set(this.structure.areaSubtree(filters.areaId))
      rows = rows.filter(row => row.area_id && areas.has(row.area_id))
    }
    const plans = rows.map(row => this.presentSaving(row))
    return {
      plans,
      totals: {
        potentialMonthly: money(plans.filter(plan => ['idea', 'negotiating'].includes(plan.status)).reduce((sum, plan) => sum + cents(plan.potentialMonthly), 0)),
        confirmedMonthly: money(plans.filter(plan => plan.status === 'confirmed').reduce((sum, plan) => sum + cents(plan.realizedMonthly), 0)),
      },
    }
  }

  createSaving(body: Record<string, unknown>, actor: Actor) {
    const templateId = text(body.templateId, 'templateId')
    const template = templateId ? this.budget.requireTemplate(templateId) : undefined
    const current = body.currentAmount !== undefined && body.currentAmount !== '' ? parseMoney(body.currentAmount, 'currentAmount') : template?.amount_cents
    if (current === undefined) throw invalid('currentAmount', 'é obrigatório quando não há despesa recorrente ligada.')
    const target = parseMoney(body.targetAmount ?? '0', 'targetAmount')
    if (target < 0) throw invalid('targetAmount', 'não pode ser negativo.')
    const areaId = text(body.areaId, 'areaId') ?? template?.area_id ?? null
    if (areaId) this.structure.requireArea(areaId)
    const id = newId('sav')
    const now = nowIso()
    return inTransaction(this.db, () => {
      this.db
        .prepare(
          `INSERT INTO financial_savings_plans (id, name, action, template_id, area_id, current_cents, target_cents, deadline, status, notes, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          text(body.name, 'name', 120) ?? (template ? `Reduzir ${template.name}` : invalidSavingName()),
          oneOf(body.action, ['cancel', 'renegotiate', 'downgrade', 'barter', 'switch_supplier', 'new_income', 'other'] as const, 'action', 'renegotiate'),
          template?.id ?? null,
          areaId,
          current,
          target,
          optionalDate(body.deadline, 'deadline'),
          oneOf(body.status, ['idea', 'negotiating'] as const, 'status', 'idea'),
          text(body.notes, 'notes', 1000),
          now,
          now,
        )
      const created = this.requireSaving(id)
      audit(this.db, actor, 'savings_plan', id, 'create', null, created)
      return this.presentSaving(created)
    })
  }

  /**
   * Potential savings never touch the budget. Confirming one changes the
   * linked recurring expense from `effectiveMonth` on.
   */
  updateSaving(id: string, body: Record<string, unknown>, actor: Actor) {
    return inTransaction(this.db, () => {
      const before = this.requireSaving(id)
      checkVersion(before as { version: number }, body.expectedVersion, 'O plano de economia')
      if (['confirmed', 'rejected', 'cancelled'].includes(before.status) && has(body, 'status') && body.status !== before.status) {
        throw new PlanningError(409, 'saving_closed', 'Este plano já foi encerrado. Crie outro.')
      }
      const status = has(body, 'status') ? oneOf(body.status, ['idea', 'negotiating', 'confirmed', 'rejected', 'cancelled'] as const, 'status') : before.status
      const target = has(body, 'targetAmount') ? parseMoney(body.targetAmount, 'targetAmount') : before.target_cents
      const current = has(body, 'currentAmount') ? parseMoney(body.currentAmount, 'currentAmount') : before.current_cents
      let effectiveMonth = before.effective_month
      let realized = before.realized_cents
      let budgetChange: unknown = null
      if (status === 'confirmed' && before.status !== 'confirmed') {
        effectiveMonth = optionalMonth(body.effectiveMonth, 'effectiveMonth') ?? today().slice(0, 7)
        const confirmedValue = has(body, 'confirmedAmount') ? parseMoney(body.confirmedAmount, 'confirmedAmount') : target
        realized = Math.max(current - confirmedValue, 0)
        if (before.template_id) {
          const template = this.budget.requireTemplate(before.template_id)
          budgetChange =
            before.action === 'cancel' && confirmedValue === 0
              ? this.budget.cancelTemplate(template.id, { fromMonth: effectiveMonth }, actor)
              : this.budget.updateTemplate(template.id, { amount: money(confirmedValue), fromMonth: effectiveMonth }, actor)
        }
      }
      this.db
        .prepare(
          `UPDATE financial_savings_plans SET name = ?, current_cents = ?, target_cents = ?, deadline = ?, status = ?, effective_month = ?, realized_cents = ?, notes = ?,
             version = version + 1, updated_at = ? WHERE id = ?`,
        )
        .run(
          has(body, 'name') ? requiredText(body.name, 'name', 120) : before.name,
          current,
          target,
          has(body, 'deadline') ? optionalDate(body.deadline, 'deadline') : before.deadline,
          status,
          effectiveMonth,
          realized,
          has(body, 'notes') ? text(body.notes, 'notes', 1000) : before.notes,
          nowIso(),
          id,
        )
      const after = this.requireSaving(id)
      audit(this.db, actor, 'savings_plan', id, status !== before.status ? status : 'update', before, after)
      return { plan: this.presentSaving(after), budgetChange }
    })
  }

  // ---------------- barters ----------------

  listBarters(filters: { status?: string } = {}) {
    let rows = this.db.prepare('SELECT * FROM financial_barters ORDER BY created_at DESC').all() as Array<Record<string, any>>
    if (filters.status) rows = rows.filter(row => row.status === filters.status)
    const barters = rows.map(row => this.presentBarter(row))
    return {
      barters,
      totals: {
        activeMonthlyValue: money(rows.filter(row => row.status === 'active').reduce((sum, row) => sum + row.monthly_value_cents, 0)),
        countsAsCash: false,
      },
    }
  }

  createBarter(body: Record<string, unknown>, actor: Actor) {
    const templateId = text(body.templateId, 'templateId')
    if (templateId) this.budget.requireTemplate(templateId)
    const areaId = text(body.areaId, 'areaId')
    if (areaId) this.structure.requireArea(areaId)
    const id = newId('btr')
    const now = nowIso()
    return inTransaction(this.db, () => {
      this.db
        .prepare(
          `INSERT INTO financial_barters (id, partner, description, area_id, template_id, monthly_value_cents, we_give, we_receive, start_month, end_month, status, notes, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          requiredText(body.partner, 'partner', 120),
          requiredText(body.description, 'description', 500),
          areaId,
          templateId,
          parseMoney(body.monthlyValue ?? '0', 'monthlyValue'),
          text(body.weGive, 'weGive', 500),
          text(body.weReceive, 'weReceive', 500),
          optionalMonth(body.startMonth, 'startMonth'),
          optionalMonth(body.endMonth, 'endMonth'),
          oneOf(body.status, ['proposed', 'negotiating', 'active', 'ended', 'cancelled'] as const, 'status', 'proposed'),
          text(body.notes, 'notes', 1000),
          now,
          now,
        )
      const created = this.db.prepare('SELECT * FROM financial_barters WHERE id = ?').get(id) as Record<string, any>
      audit(this.db, actor, 'barter', id, 'create', null, created)
      return this.presentBarter(created)
    })
  }

  updateBarter(id: string, body: Record<string, unknown>, actor: Actor) {
    return inTransaction(this.db, () => {
      const before = this.db.prepare('SELECT * FROM financial_barters WHERE id = ?').get(id) as Record<string, any> | undefined
      if (!before) throw new PlanningError(404, 'barter_not_found', 'Permuta não encontrada.')
      checkVersion(before as { version: number }, body.expectedVersion, 'A permuta')
      this.db
        .prepare(
          `UPDATE financial_barters SET description = ?, monthly_value_cents = ?, we_give = ?, we_receive = ?, start_month = ?, end_month = ?, status = ?, notes = ?,
             version = version + 1, updated_at = ? WHERE id = ?`,
        )
        .run(
          has(body, 'description') ? requiredText(body.description, 'description', 500) : before.description,
          has(body, 'monthlyValue') ? parseMoney(body.monthlyValue, 'monthlyValue') : before.monthly_value_cents,
          has(body, 'weGive') ? text(body.weGive, 'weGive', 500) : before.we_give,
          has(body, 'weReceive') ? text(body.weReceive, 'weReceive', 500) : before.we_receive,
          has(body, 'startMonth') ? optionalMonth(body.startMonth, 'startMonth') : before.start_month,
          has(body, 'endMonth') ? optionalMonth(body.endMonth, 'endMonth') : before.end_month,
          has(body, 'status') ? oneOf(body.status, ['proposed', 'negotiating', 'active', 'ended', 'cancelled'] as const, 'status') : before.status,
          has(body, 'notes') ? text(body.notes, 'notes', 1000) : before.notes,
          nowIso(),
          id,
        )
      const after = this.db.prepare('SELECT * FROM financial_barters WHERE id = ?').get(id) as Record<string, any>
      audit(this.db, actor, 'barter', id, 'update', before, after)
      return this.presentBarter(after)
    })
  }

  // ---------------- internals ----------------

  private liveValue(link: GoalLink): number | null {
    if (!this.overview) return null
    const month = link.to ?? link.from ?? today().slice(0, 7)
    const months: string[] = []
    if (link.from && link.to) {
      for (let m = link.from; m <= link.to; m = nextMonth(m)) months.push(m)
    } else months.push(month)
    let total = 0
    for (const m of months) {
      const totals = this.overview({ month: m, areaId: link.areaId }).totals
      if (link.type === 'net_result') total += cents(totals.netResultRealized as string | null)
      else if (link.type === 'income_received') total += cents(totals.incomeReceived as string | null)
      else if (link.type === 'expense_total') total += cents(totals.expensesRealized as string | null)
    }
    return total
  }

  private requireSaving(id: string) {
    const row = this.db.prepare('SELECT * FROM financial_savings_plans WHERE id = ?').get(id) as Record<string, any> | undefined
    if (!row) throw new PlanningError(404, 'saving_not_found', 'Plano de economia não encontrado.')
    return row
  }

  private presentSaving(row: Record<string, any>) {
    const potential = Math.max(row.current_cents - row.target_cents, 0)
    return {
      id: row.id,
      name: row.name,
      action: row.action,
      templateId: row.template_id,
      area: this.structure.areaRef(row.area_id),
      current: money(row.current_cents),
      target: money(row.target_cents),
      potentialMonthly: money(potential),
      potentialYearly: money(potential * 12),
      realizedMonthly: money(row.realized_cents),
      realizedYearly: row.realized_cents === null ? null : money(row.realized_cents * 12),
      deadline: row.deadline,
      status: row.status,
      effectiveMonth: row.effective_month,
      reducesBudget: row.status === 'confirmed',
      notes: row.notes,
      version: row.version,
      updatedAt: row.updated_at,
    }
  }

  private presentBarter(row: Record<string, any>) {
    return {
      id: row.id,
      partner: row.partner,
      description: row.description,
      area: this.structure.areaRef(row.area_id),
      templateId: row.template_id,
      monthlyValue: money(row.monthly_value_cents),
      countsAsCash: false,
      weGive: row.we_give,
      weReceive: row.we_receive,
      startMonth: row.start_month,
      endMonth: row.end_month,
      status: row.status,
      notes: row.notes,
      version: row.version,
    }
  }

  private values(body: Record<string, unknown>) {
    const metric = oneOf(body.metric, ['amount', 'count'] as const, 'metric', 'amount')
    const parse = (value: unknown, field: string) => {
      if (value === undefined || value === null || value === '') return null
      return metric === 'amount' ? parseMoney(value, field) : optionalInt(value, field, 0, 1_000_000_000)
    }
    const target = parse(body.target, 'target')
    if (target === null) throw invalid('target', 'é obrigatório.')
    const areaId = text(body.areaId, 'areaId')
    if (areaId) this.structure.requireArea(areaId)
    let links: string | null = null
    if (body.link && typeof body.link === 'object') {
      const link = body.link as Record<string, unknown>
      const parsed: GoalLink = { type: oneOf(link.type, ['net_result', 'income_received', 'expense_total', 'manual'] as const, 'link.type') }
      const linkArea = text(link.areaId, 'link.areaId') ?? areaId
      if (linkArea) parsed.areaId = this.structure.requireArea(linkArea).id
      const from = optionalMonth(link.from, 'link.from')
      const to = optionalMonth(link.to, 'link.to')
      if (from) parsed.from = from
      if (to) parsed.to = to
      links = JSON.stringify(parsed)
    } else if (typeof body.link === 'string' && body.link) {
      links = body.link
    }
    let scenario: string | null = null
    if (body.scenario && typeof body.scenario === 'object') {
      this.simulateBreakEven(body.scenario as BreakEvenInput)
      scenario = JSON.stringify(body.scenario)
    } else if (typeof body.scenario === 'string' && body.scenario) scenario = body.scenario
    return {
      name: requiredText(body.name, 'name', 120),
      area_id: areaId,
      kind: oneOf(body.kind, ['financial', 'commercial'] as const, 'kind', 'financial'),
      metric,
      target_value: target,
      current_value: parse(body.current, 'current') ?? 0,
      direction: oneOf(body.direction, ['increase', 'decrease'] as const, 'direction', 'increase'),
      baseline_value: parse(body.baseline, 'baseline'),
      deadline: optionalDate(body.deadline, 'deadline'),
      status: oneOf(body.status, ['active', 'achieved', 'missed', 'paused', 'cancelled'] as const, 'status', 'active'),
      owner: text(body.owner, 'owner', 80),
      links,
      scenario,
      notes: text(body.notes, 'notes', 1000),
    }
  }

  private body(row: Record<string, any>): Record<string, unknown> {
    const format = (value: number | null) => (value === null || value === undefined ? null : row.metric === 'amount' ? money(value) : value)
    return {
      name: row.name,
      areaId: row.area_id,
      kind: row.kind,
      metric: row.metric,
      target: format(row.target_value),
      current: format(row.current_value),
      direction: row.direction,
      baseline: format(row.baseline_value),
      deadline: row.deadline,
      status: row.status,
      owner: row.owner,
      link: row.links,
      scenario: row.scenario,
      notes: row.notes,
    }
  }
}

function nextMonth(month: string) {
  const [year, mon] = month.split('-').map(Number)
  return mon === 12 ? `${year + 1}-01` : `${year}-${String(mon + 1).padStart(2, '0')}`
}

function parsePercentAllowZero(value: unknown) {
  if (value === 0 || value === '0' || value === '0.00') return 0
  return parsePercent(value, 'taxPercent')
}

function invalidSavingName(): never {
  throw invalid('name', 'é obrigatório quando não há despesa recorrente ligada.')
}
