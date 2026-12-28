import type { FinanceDb } from '../finance/db.js'
import {
  type Actor,
  PlanningError,
  addMonths,
  audit,
  checkVersion,
  dueDate,
  has,
  inTransaction,
  invalid,
  money,
  monthDiff,
  monthsBetween,
  newId,
  nowIso,
  oneOf,
  optionalDate,
  optionalInt,
  optionalMonth,
  parseMoney,
  requireMonth,
  requiredText,
  text,
  today,
} from './common.js'
import type { LedgerService, TxSource } from './ledger.js'
import type { StructureService } from './structure.js'

export const PERIODICITIES = ['monthly', 'bimonthly', 'quarterly', 'semiannual', 'yearly', 'installments'] as const
export const PRIORITIES = ['critical', 'high', 'normal', 'low'] as const
export const NATURES = ['mandatory', 'negotiable', 'temporary'] as const
export const ITEM_STATUSES = [
  'planned',
  'awaiting_charge',
  'charge_identified',
  'partially_paid',
  'paid',
  'overdue',
  'cancelled',
  'negotiating',
  'unfunded',
] as const
/** Statuses a person sets; the others are derived from payments and coverage. */
const MANUAL_STATUSES = new Set(['planned', 'awaiting_charge', 'cancelled', 'negotiating'])

const STEP: Record<string, number> = { monthly: 1, bimonthly: 2, quarterly: 3, semiannual: 6, yearly: 12, installments: 1 }

export interface TemplateRow {
  id: string
  name: string
  category_id: string | null
  area_id: string | null
  amount_cents: number
  periodicity: (typeof PERIODICITIES)[number]
  total_installments: number | null
  due_day: number | null
  start_month: string
  end_month: string | null
  priority: string
  nature: string
  responsible: string | null
  payment_method: string | null
  card_label: string | null
  notes: string | null
  status: 'active' | 'ended' | 'cancelled'
  version: number
  created_at: string
  updated_at: string
}

export interface ItemRow {
  id: string
  month: string
  template_id: string | null
  name: string
  category_id: string | null
  area_id: string | null
  planned_cents: number
  due_date: string | null
  priority: string
  nature: string
  responsible: string | null
  payment_method: string | null
  installment_number: number | null
  status: (typeof ITEM_STATUSES)[number]
  detached: number
  external_key: string | null
  notes: string | null
  version: number
  created_at: string
  updated_at: string
}

export class BudgetService {
  constructor(
    private readonly db: FinanceDb,
    private readonly structure: StructureService,
    private readonly ledger: LedgerService,
  ) {}

  // ---------------- templates (recurrence) ----------------

  listTemplates(filters: { status?: string; areaId?: string } = {}) {
    let rows = this.db.prepare('SELECT * FROM financial_budget_templates ORDER BY name').all() as TemplateRow[]
    if (filters.status) rows = rows.filter(row => row.status === filters.status)
    if (filters.areaId) {
      const areas = new Set(this.structure.areaSubtree(filters.areaId))
      rows = rows.filter(row => row.area_id && areas.has(row.area_id))
    }
    return { templates: rows.map(row => this.presentTemplate(row)) }
  }

  requireTemplate(id: string) {
    const row = this.db.prepare('SELECT * FROM financial_budget_templates WHERE id = ?').get(id) as TemplateRow | undefined
    if (!row) throw new PlanningError(404, 'template_not_found', 'Despesa recorrente não encontrada.')
    return row
  }

  /**
   * A recurring expense (rent, subscription) or a manual installment plan
   * (card not on Pluggy). Months are generated up to `generateUntil`.
   */
  createTemplate(body: Record<string, unknown>, actor: Actor) {
    const externalKey = text(body.externalKey, 'externalKey', 200)
    if (externalKey) {
      const existing = this.db.prepare('SELECT * FROM financial_budget_templates WHERE external_key = ?').get(externalKey) as TemplateRow | undefined
      if (existing) return { template: this.presentTemplate(existing), generated: [] as string[], deduplicated: true }
    }
    const values = this.templateValues(body)
    const id = newId('tpl')
    const now = nowIso()
    return inTransaction(this.db, () => {
      this.db
        .prepare(
          `INSERT INTO financial_budget_templates (id, name, category_id, area_id, amount_cents, periodicity, total_installments, due_day,
             start_month, end_month, priority, nature, responsible, payment_method, card_label, notes, status, external_key, created_at, updated_at)
           VALUES (@id, @name, @category_id, @area_id, @amount_cents, @periodicity, @total_installments, @due_day,
             @start_month, @end_month, @priority, @nature, @responsible, @payment_method, @card_label, @notes, 'active', @external_key, @now, @now)`,
        )
        .run({ ...values, id, now, external_key: externalKey })
      const created = this.requireTemplate(id)
      audit(this.db, actor, 'budget_template', id, 'create', null, created)
      const until = optionalMonth(body.generateUntil, 'generateUntil') ?? this.defaultHorizon(created)
      const generated = this.generate(created, created.start_month, until, actor)
      return { template: this.presentTemplate(created), generated }
    })
  }

  /**
   * Changes the recurrence from `fromMonth` on. Months before it, and any
   * month edited by hand ("só este mês"), keep their values.
   */
  updateTemplate(id: string, body: Record<string, unknown>, actor: Actor) {
    return inTransaction(this.db, () => {
      const before = this.requireTemplate(id)
      checkVersion(before, body.expectedVersion, 'A despesa recorrente')
      const fromMonth = optionalMonth(body.fromMonth, 'fromMonth') ?? today().slice(0, 7)
      const merged = this.templateValues({ ...this.templateBody(before), ...body })
      this.db
        .prepare(
          `UPDATE financial_budget_templates SET name = @name, category_id = @category_id, area_id = @area_id, amount_cents = @amount_cents,
             periodicity = @periodicity, total_installments = @total_installments, due_day = @due_day, start_month = @start_month,
             end_month = @end_month, priority = @priority, nature = @nature, responsible = @responsible, payment_method = @payment_method,
             card_label = @card_label, notes = @notes, version = version + 1, updated_at = @now
           WHERE id = @id`,
        )
        .run({ ...merged, id, now: nowIso() })
      const after = this.requireTemplate(id)
      audit(this.db, actor, 'budget_template', id, 'update', before, after)
      const result = this.reflow(after, fromMonth, actor)
      return { template: this.presentTemplate(after), ...result }
    })
  }

  /** Stops a recurrence. Paid or matched months are kept; open future months are cancelled. */
  cancelTemplate(id: string, body: Record<string, unknown>, actor: Actor) {
    return inTransaction(this.db, () => {
      const before = this.requireTemplate(id)
      checkVersion(before, body.expectedVersion, 'A despesa recorrente')
      const fromMonth = optionalMonth(body.fromMonth, 'fromMonth') ?? today().slice(0, 7)
      const endMonth = addMonths(fromMonth, -1)
      this.db
        .prepare(`UPDATE financial_budget_templates SET status = 'cancelled', end_month = ?, version = version + 1, updated_at = ? WHERE id = ?`)
        .run(endMonth < before.start_month ? before.start_month : endMonth, nowIso(), id)
      const cancelled: string[] = []
      for (const item of this.itemsOfTemplate(id).filter(row => row.month >= fromMonth)) {
        if (this.realized(item.id) > 0 || item.status === 'cancelled') continue
        this.db.prepare(`UPDATE financial_budget_items SET status = 'cancelled', version = version + 1, updated_at = ? WHERE id = ?`).run(nowIso(), item.id)
        this.cancelFundingOf(item.id, actor)
        cancelled.push(item.month)
      }
      const after = this.requireTemplate(id)
      audit(this.db, actor, 'budget_template', id, 'cancel', before, { ...after, cancelledMonths: cancelled })
      return { template: this.presentTemplate(after), cancelledMonths: cancelled }
    })
  }

  /** Creates the missing months of every active template up to `until`. Idempotent. */
  generateAll(until: string, actor: Actor) {
    requireMonth(until, 'until')
    return inTransaction(this.db, () => {
      const templates = this.db.prepare(`SELECT * FROM financial_budget_templates WHERE status = 'active'`).all() as TemplateRow[]
      let created = 0
      for (const template of templates) created += this.generate(template, template.start_month, until, actor).length
      return { created, until }
    })
  }

  // ---------------- month items ----------------

  listItems(filters: { month?: string; from?: string; to?: string; areaId?: string; status?: string; categoryId?: string }) {
    const conditions: string[] = []
    const params: Record<string, unknown> = {}
    if (filters.month) {
      conditions.push('month = @month')
      params.month = requireMonth(filters.month)
    }
    if (filters.from) {
      conditions.push('month >= @from')
      params.from = requireMonth(filters.from, 'from')
    }
    if (filters.to) {
      conditions.push('month <= @to')
      params.to = requireMonth(filters.to, 'to')
    }
    let rows = this.db
      .prepare(`SELECT * FROM financial_budget_items ${conditions.length ? `WHERE ${conditions.join(' AND ')}` : ''} ORDER BY month, due_date, name`)
      .all(params) as ItemRow[]
    if (filters.areaId) {
      const areas = new Set(this.structure.areaSubtree(filters.areaId))
      rows = rows.filter(row => row.area_id && areas.has(row.area_id))
    }
    if (filters.categoryId) {
      const categories = new Set(this.structure.categorySubtree(filters.categoryId))
      rows = rows.filter(row => row.category_id && categories.has(row.category_id))
    }
    let items = rows.map(row => this.presentItem(row))
    if (filters.status) items = items.filter(item => item.status === filters.status || item.storedStatus === filters.status)
    return { items }
  }

  requireItem(id: string) {
    const row = this.db.prepare('SELECT * FROM financial_budget_items WHERE id = ?').get(id) as ItemRow | undefined
    if (!row) throw new PlanningError(404, 'budget_item_not_found', 'Item de orçamento não encontrado.')
    return row
  }

  getItem(id: string) {
    return this.presentItem(this.requireItem(id))
  }

  /** A one-off planned expense (exists even before any bank charge). */
  createItem(body: Record<string, unknown>, actor: Actor) {
    const month = requireMonth(body.month)
    const values = this.itemValues(body, month)
    const externalKey = text(body.externalKey, 'externalKey', 200)
    if (externalKey) {
      const existing = this.db.prepare('SELECT * FROM financial_budget_items WHERE external_key = ?').get(externalKey) as ItemRow | undefined
      if (existing) return { ...this.presentItem(existing), deduplicated: true }
    }
    const id = newId('bud')
    const now = nowIso()
    return inTransaction(this.db, () => {
      this.db
        .prepare(
          `INSERT INTO financial_budget_items (id, month, template_id, name, category_id, area_id, planned_cents, due_date, priority, nature,
             responsible, payment_method, status, external_key, notes, created_at, updated_at)
           VALUES (@id, @month, NULL, @name, @category_id, @area_id, @planned_cents, @due_date, @priority, @nature,
             @responsible, @payment_method, @status, @external_key, @notes, @now, @now)`,
        )
        .run({ ...values, id, month, external_key: externalKey, now })
      const created = this.requireItem(id)
      audit(this.db, actor, 'budget_item', id, 'create', null, created)
      return this.presentItem(created)
    })
  }

  /** Edits one month only. The recurrence, if any, is left alone. */
  updateItem(id: string, body: Record<string, unknown>, actor: Actor) {
    return inTransaction(this.db, () => {
      const before = this.requireItem(id)
      checkVersion(before, body.expectedVersion, 'O item de orçamento')
      const values = this.itemValues({ ...this.itemBody(before), ...body }, before.month)
      const touchesValues = ['name', 'amount', 'plannedAmount', 'dueDate', 'categoryId', 'areaId'].some(key => has(body, key))
      this.db
        .prepare(
          `UPDATE financial_budget_items SET name = @name, category_id = @category_id, area_id = @area_id, planned_cents = @planned_cents,
             due_date = @due_date, priority = @priority, nature = @nature, responsible = @responsible, payment_method = @payment_method,
             status = @status, notes = @notes, detached = @detached, version = version + 1, updated_at = @now
           WHERE id = @id`,
        )
        .run({ ...values, detached: before.template_id && touchesValues ? 1 : before.detached, id, now: nowIso() })
      const after = this.requireItem(id)
      if (after.status === 'cancelled' && before.status !== 'cancelled') this.cancelFundingOf(id, actor)
      audit(this.db, actor, 'budget_item', id, 'update', before, after)
      return this.presentItem(after)
    })
  }

  /** Copies every item of a month to another, skipping what is already there. */
  copyMonth(fromMonth: string, toMonth: string, actor: Actor, { includeRecurring = false } = {}) {
    requireMonth(fromMonth, 'fromMonth')
    requireMonth(toMonth, 'toMonth')
    if (fromMonth === toMonth) throw invalid('toMonth', 'precisa ser diferente do mês de origem.')
    return inTransaction(this.db, () => {
      const source = this.db.prepare(`SELECT * FROM financial_budget_items WHERE month = ? AND status <> 'cancelled'`).all(fromMonth) as ItemRow[]
      const created: string[] = []
      const skipped: Array<{ name: string; reason: string }> = []
      for (const item of source) {
        if (item.template_id && !includeRecurring) {
          const generated = this.generate(this.requireTemplate(item.template_id), toMonth, toMonth, actor)
          if (generated.length) created.push(...generated)
          else skipped.push({ name: item.name, reason: 'recorrente já existe ou não cai neste mês' })
          continue
        }
        const key = `copy:${item.id}:${toMonth}`
        const clash = this.db
          .prepare(`SELECT id FROM financial_budget_items WHERE (external_key = ? OR (month = ? AND lower(name) = lower(?) AND template_id IS NULL)) LIMIT 1`)
          .get(key, toMonth, item.name) as { id: string } | undefined
        if (clash) {
          skipped.push({ name: item.name, reason: 'já existe no mês de destino' })
          continue
        }
        const result = this.createItem(
          {
            ...this.itemBody(item),
            month: toMonth,
            dueDate: item.due_date ? dueDate(toMonth, Number(item.due_date.slice(8, 10))) : null,
            status: 'planned',
            externalKey: key,
          },
          actor,
        )
        created.push(result.id)
      }
      return { fromMonth, toMonth, created: created.length, skipped }
    })
  }

  // ---------------- realized: matching transactions ----------------

  /** Records that a transaction (or part of it) paid an item. Prevents counting one payment twice. */
  matchTransaction(itemId: string, body: Record<string, unknown>, actor: Actor) {
    const source = oneOf(body.source, ['pluggy', 'manual'] as const, 'source', 'pluggy') as TxSource
    const transactionId = requiredText(body.transactionId, 'transactionId')
    return inTransaction(this.db, () => {
      const item = this.requireItem(itemId)
      const entry = this.ledger.entry(source, transactionId)
      if (entry.flow !== 'expense') throw new PlanningError(409, 'not_an_expense', `Só despesas pagam um item de orçamento (esta é ${entry.flow}).`)
      const amount = has(body, 'amount') && body.amount !== '' ? parseMoney(body.amount, 'amount') : Math.abs(entry.amountCents)
      const used = (
        this.db
          .prepare(
            `SELECT coalesce(sum(amount_cents), 0) AS used FROM financial_budget_matches
              WHERE transaction_src = ? AND transaction_id = ? AND status = 'confirmed' AND budget_item_id <> ?`,
          )
          .get(source, transactionId, itemId) as { used: number }
      ).used
      if (amount <= 0) throw invalid('amount', 'precisa ser positivo.')
      if (used + amount > Math.abs(entry.amountCents)) {
        throw new PlanningError(409, 'transaction_overallocated', `A transação vale ${money(Math.abs(entry.amountCents))} e já pagou ${money(used)} de outros itens.`)
      }
      this.db
        .prepare(
          `INSERT INTO financial_budget_matches (id, budget_item_id, transaction_id, transaction_src, amount_cents, status, created_at)
           VALUES (?, ?, ?, ?, ?, 'confirmed', ?)
           ON CONFLICT(budget_item_id, transaction_src, transaction_id) DO UPDATE SET amount_cents = excluded.amount_cents, status = 'confirmed'`,
        )
        .run(newId('bmt'), itemId, transactionId, source, amount, nowIso())
      audit(this.db, actor, 'budget_item', itemId, 'match', null, { source, transactionId, amount: money(amount) })
      return this.presentItem(this.requireItem(item.id))
    })
  }

  unmatchTransaction(itemId: string, body: Record<string, unknown>, actor: Actor) {
    const source = oneOf(body.source, ['pluggy', 'manual'] as const, 'source', 'pluggy')
    const transactionId = requiredText(body.transactionId, 'transactionId')
    return inTransaction(this.db, () => {
      this.requireItem(itemId)
      const removed = this.db
        .prepare(`DELETE FROM financial_budget_matches WHERE budget_item_id = ? AND transaction_src = ? AND transaction_id = ?`)
        .run(itemId, source, transactionId).changes
      if (!removed) throw new PlanningError(404, 'match_not_found', 'Esta transação não estava ligada ao item.')
      audit(this.db, actor, 'budget_item', itemId, 'unmatch', { source, transactionId }, null)
      return this.getItem(itemId)
    })
  }

  realized(itemId: string) {
    return (
      this.db
        .prepare(`SELECT coalesce(sum(amount_cents), 0) AS total FROM financial_budget_matches WHERE budget_item_id = ? AND status = 'confirmed'`)
        .get(itemId) as { total: number }
    ).total
  }

  matches(itemId: string) {
    return this.db
      .prepare(`SELECT * FROM financial_budget_matches WHERE budget_item_id = ? AND status = 'confirmed' ORDER BY created_at`)
      .all(itemId) as Array<{ transaction_id: string; transaction_src: TxSource; amount_cents: number }>
  }

  /** Funded amount from active allocations, computed by the funding service formula. */
  fundedOf(itemId: string): number {
    const rows = this.db
      .prepare(
        `SELECT f.mode, f.amount_cents, f.share_bp, e.expected_cents, e.status AS income_status
           FROM financial_funding_allocations f
           JOIN financial_expected_incomes e ON e.id = f.expected_income_id
          WHERE f.budget_item_id = ? AND f.status = 'active'`,
      )
      .all(itemId) as Array<{ mode: string; amount_cents: number | null; share_bp: number | null; expected_cents: number; income_status: string }>
    return rows.reduce(
      (sum, row) => sum + (row.mode === 'fixed' ? (row.amount_cents ?? 0) : Math.floor((row.expected_cents * (row.share_bp ?? 0)) / 10000)),
      0,
    )
  }

  /**
   * The status a person sees. Paid/partial come from matched payments,
   * overdue from the due date, unfunded from the funding allocations.
   */
  effectiveStatus(row: ItemRow, realized = this.realized(row.id), funded = this.fundedOf(row.id)): ItemRow['status'] {
    if (row.status === 'cancelled') return 'cancelled'
    if (row.planned_cents > 0 && realized >= row.planned_cents) return 'paid'
    if (realized > 0) return 'partially_paid'
    if (row.status === 'negotiating') return 'negotiating'
    if (row.due_date && row.due_date < today()) return 'overdue'
    if (row.status === 'charge_identified') return 'charge_identified'
    if (row.planned_cents > 0 && funded < row.planned_cents) return 'unfunded'
    return MANUAL_STATUSES.has(row.status) ? row.status : 'planned'
  }

  presentItem(row: ItemRow) {
    const realized = this.realized(row.id)
    const funded = this.fundedOf(row.id)
    return {
      id: row.id,
      month: row.month,
      name: row.name,
      templateId: row.template_id,
      recurring: Boolean(row.template_id),
      editedThisMonthOnly: Boolean(row.detached),
      installment: row.installment_number,
      category: this.structure.categoryRef(row.category_id),
      area: this.structure.areaRef(row.area_id),
      planned: money(row.planned_cents),
      realized: money(realized),
      remaining: money(Math.max(row.planned_cents - realized, 0)),
      funded: money(Math.min(funded, row.planned_cents)),
      unfunded: money(row.status === 'cancelled' ? 0 : Math.max(row.planned_cents - funded, 0)),
      dueDate: row.due_date,
      priority: row.priority,
      nature: row.nature,
      responsible: row.responsible,
      paymentMethod: row.payment_method,
      status: this.effectiveStatus(row, realized, funded),
      storedStatus: row.status,
      notes: row.notes,
      matches: this.matches(row.id).map(match => ({ source: match.transaction_src, transactionId: match.transaction_id, amount: money(match.amount_cents) })),
      version: row.version,
      updatedAt: row.updated_at,
    }
  }

  presentTemplate(row: TemplateRow) {
    return {
      id: row.id,
      name: row.name,
      category: this.structure.categoryRef(row.category_id),
      area: this.structure.areaRef(row.area_id),
      amount: money(row.amount_cents),
      periodicity: row.periodicity,
      totalInstallments: row.total_installments,
      totalContracted: row.periodicity === 'installments' && row.total_installments ? money(row.amount_cents * row.total_installments) : null,
      dueDay: row.due_day,
      startMonth: row.start_month,
      endMonth: row.end_month ?? this.lastInstallmentMonth(row),
      priority: row.priority,
      nature: row.nature,
      responsible: row.responsible,
      paymentMethod: row.payment_method,
      cardLabel: row.card_label,
      notes: row.notes,
      status: row.status,
      version: row.version,
      updatedAt: row.updated_at,
    }
  }

  // ---------------- internals ----------------

  /** Generates template months in [from, until] that fall on its schedule. Returns created ids. */
  private generate(template: TemplateRow, from: string, until: string, actor: Actor): string[] {
    if (template.status !== 'active') return []
    const created: string[] = []
    const start = from < template.start_month ? template.start_month : from
    const last = template.end_month ?? this.lastInstallmentMonth(template)
    const end = last && last < until ? last : until
    if (start > end) return created
    const insert = this.db.prepare(
      `INSERT OR IGNORE INTO financial_budget_items (id, month, template_id, name, category_id, area_id, planned_cents, due_date, priority, nature,
         responsible, payment_method, installment_number, status, created_at, updated_at)
       VALUES (@id, @month, @template_id, @name, @category_id, @area_id, @planned_cents, @due_date, @priority, @nature,
         @responsible, @payment_method, @installment_number, 'planned', @now, @now)`,
    )
    for (const month of monthsBetween(start, end)) {
      if (!this.fallsOn(template, month)) continue
      const id = newId('bud')
      const installment = template.periodicity === 'installments' ? monthDiff(template.start_month, month) + 1 : null
      const result = insert.run({
        id,
        month,
        template_id: template.id,
        name: installment ? `${template.name} (${installment}/${template.total_installments})` : template.name,
        category_id: template.category_id,
        area_id: template.area_id,
        planned_cents: template.amount_cents,
        due_date: dueDate(month, template.due_day),
        priority: template.priority,
        nature: template.nature,
        responsible: template.responsible,
        payment_method: template.payment_method,
        installment_number: installment,
        now: nowIso(),
      })
      if (result.changes) {
        created.push(id)
        audit(this.db, actor, 'budget_item', id, 'generate', null, { templateId: template.id, month })
      }
    }
    return created
  }

  /** Applies a changed template to open, not hand-edited months from fromMonth on. */
  private reflow(template: TemplateRow, fromMonth: string, actor: Actor) {
    const updated: string[] = []
    const removed: string[] = []
    const kept: Array<{ month: string; reason: string }> = []
    for (const item of this.itemsOfTemplate(template.id).filter(row => row.month >= fromMonth)) {
      const paid = this.realized(item.id) > 0
      if (!this.fallsOn(template, item.month) || (template.end_month && item.month > template.end_month)) {
        if (paid) kept.push({ month: item.month, reason: 'já tem pagamento' })
        else {
          this.cancelFundingOf(item.id, actor)
          this.db.prepare('DELETE FROM financial_budget_items WHERE id = ?').run(item.id)
          removed.push(item.month)
        }
        continue
      }
      if (item.detached) {
        kept.push({ month: item.month, reason: 'editado só naquele mês' })
        continue
      }
      if (paid) {
        kept.push({ month: item.month, reason: 'já tem pagamento' })
        continue
      }
      const installment = template.periodicity === 'installments' ? monthDiff(template.start_month, item.month) + 1 : null
      this.db
        .prepare(
          `UPDATE financial_budget_items SET name = ?, category_id = ?, area_id = ?, planned_cents = ?, due_date = ?, priority = ?, nature = ?,
             responsible = ?, payment_method = ?, installment_number = ?, version = version + 1, updated_at = ? WHERE id = ?`,
        )
        .run(
          installment ? `${template.name} (${installment}/${template.total_installments})` : template.name,
          template.category_id,
          template.area_id,
          template.amount_cents,
          dueDate(item.month, template.due_day),
          template.priority,
          template.nature,
          template.responsible,
          template.payment_method,
          installment,
          nowIso(),
          item.id,
        )
      updated.push(item.month)
    }
    const lastExisting = this.itemsOfTemplate(template.id).map(row => row.month).sort().pop()
    const until = lastExisting && lastExisting > fromMonth ? lastExisting : this.defaultHorizon(template)
    const generated = this.generate(template, fromMonth, until, actor)
    return { updatedMonths: updated, removedMonths: removed, keptMonths: kept, generated: generated.length }
  }

  private cancelFundingOf(itemId: string, actor: Actor) {
    const rows = this.db.prepare(`SELECT id FROM financial_funding_allocations WHERE budget_item_id = ? AND status = 'active'`).all(itemId) as Array<{ id: string }>
    for (const row of rows) {
      this.db.prepare(`UPDATE financial_funding_allocations SET status = 'cancelled', version = version + 1, updated_at = ? WHERE id = ?`).run(nowIso(), row.id)
      audit(this.db, actor, 'funding_allocation', row.id, 'cancel', null, { reason: 'item cancelado ou removido' })
    }
  }

  private itemsOfTemplate(templateId: string) {
    return this.db.prepare('SELECT * FROM financial_budget_items WHERE template_id = ? ORDER BY month').all(templateId) as ItemRow[]
  }

  private fallsOn(template: TemplateRow, month: string) {
    const diff = monthDiff(template.start_month, month)
    if (diff < 0) return false
    if (template.periodicity === 'installments') return diff < (template.total_installments ?? 0)
    return diff % STEP[template.periodicity] === 0
  }

  private lastInstallmentMonth(template: Pick<TemplateRow, 'periodicity' | 'total_installments' | 'start_month'>) {
    if (template.periodicity !== 'installments' || !template.total_installments) return null
    return addMonths(template.start_month, template.total_installments - 1)
  }

  private defaultHorizon(template: TemplateRow) {
    const installmentsEnd = this.lastInstallmentMonth(template)
    if (installmentsEnd) return installmentsEnd
    const base = template.start_month > today().slice(0, 7) ? template.start_month : today().slice(0, 7)
    return addMonths(base, 11)
  }

  private templateValues(body: Record<string, unknown>) {
    const periodicity = oneOf(body.periodicity, PERIODICITIES, 'periodicity', 'monthly')
    const categoryId = text(body.categoryId, 'categoryId')
    const category = categoryId ? this.structure.requireCategory(categoryId) : undefined
    const areaId = text(body.areaId, 'areaId') ?? category?.area_id ?? null
    if (areaId) this.structure.requireArea(areaId)
    const startMonth = requireMonth(body.startMonth, 'startMonth')
    const endMonth = optionalMonth(body.endMonth, 'endMonth')
    if (endMonth && endMonth < startMonth) throw invalid('endMonth', 'não pode ser antes de startMonth.')
    const totalInstallments = optionalInt(body.totalInstallments, 'totalInstallments', 1, 480)
    if (periodicity === 'installments' && !totalInstallments) throw invalid('totalInstallments', 'é obrigatório para parcelamentos.')
    let amount = has(body, 'amount') && body.amount !== '' && body.amount !== null ? parseMoney(body.amount, 'amount') : null
    if (amount === null && body.totalAmount !== undefined && totalInstallments) {
      const total = parseMoney(body.totalAmount, 'totalAmount')
      amount = Math.round(total / totalInstallments)
    }
    if (amount === null || amount < 0) throw invalid('amount', 'é obrigatório e não pode ser negativo.')
    return {
      name: requiredText(body.name, 'name', 120),
      category_id: categoryId,
      area_id: areaId,
      amount_cents: amount,
      periodicity,
      total_installments: periodicity === 'installments' ? totalInstallments : null,
      due_day: optionalInt(body.dueDay, 'dueDay', 1, 31),
      start_month: startMonth,
      end_month: endMonth,
      priority: oneOf(body.priority, PRIORITIES, 'priority', 'normal'),
      nature: oneOf(body.nature, NATURES, 'nature', 'mandatory'),
      responsible: text(body.responsible, 'responsible', 80),
      payment_method: text(body.paymentMethod, 'paymentMethod', 80),
      card_label: text(body.cardLabel, 'cardLabel', 80),
      notes: text(body.notes, 'notes', 1000),
    }
  }

  private templateBody(row: TemplateRow): Record<string, unknown> {
    return {
      name: row.name,
      categoryId: row.category_id,
      areaId: row.area_id,
      amount: money(row.amount_cents),
      periodicity: row.periodicity,
      totalInstallments: row.total_installments,
      dueDay: row.due_day,
      startMonth: row.start_month,
      endMonth: row.end_month,
      priority: row.priority,
      nature: row.nature,
      responsible: row.responsible,
      paymentMethod: row.payment_method,
      cardLabel: row.card_label,
      notes: row.notes,
    }
  }

  private itemValues(body: Record<string, unknown>, month: string) {
    const categoryId = text(body.categoryId, 'categoryId')
    const category = categoryId ? this.structure.requireCategory(categoryId) : undefined
    const areaId = text(body.areaId, 'areaId') ?? category?.area_id ?? null
    if (areaId) this.structure.requireArea(areaId)
    const amountRaw = body.amount ?? body.plannedAmount
    if (amountRaw === undefined || amountRaw === null || amountRaw === '') throw invalid('amount', 'é obrigatório.')
    const planned = parseMoney(amountRaw, 'amount')
    if (planned < 0) throw invalid('amount', 'não pode ser negativo.')
    const due = optionalDate(body.dueDate, 'dueDate')
    if (due && due.slice(0, 7) !== month && Math.abs(monthDiff(month, due.slice(0, 7))) > 1) {
      throw invalid('dueDate', 'precisa ficar no mês de referência ou ao lado dele.')
    }
    const status = oneOf(body.status, ITEM_STATUSES, 'status', 'planned')
    if (!MANUAL_STATUSES.has(status) && status !== 'charge_identified') {
      throw invalid('status', 'pago, parcial, vencido e sem cobertura são calculados; use planned, awaiting_charge, charge_identified, negotiating ou cancelled.')
    }
    return {
      name: requiredText(body.name, 'name', 120),
      category_id: categoryId,
      area_id: areaId,
      planned_cents: planned,
      due_date: due,
      priority: oneOf(body.priority, PRIORITIES, 'priority', 'normal'),
      nature: oneOf(body.nature, NATURES, 'nature', 'mandatory'),
      responsible: text(body.responsible, 'responsible', 80),
      payment_method: text(body.paymentMethod, 'paymentMethod', 80),
      status,
      notes: text(body.notes, 'notes', 1000),
    }
  }

  private itemBody(row: ItemRow): Record<string, unknown> {
    return {
      name: row.name,
      categoryId: row.category_id,
      areaId: row.area_id,
      amount: money(row.planned_cents),
      dueDate: row.due_date,
      priority: row.priority,
      nature: row.nature,
      responsible: row.responsible,
      paymentMethod: row.payment_method,
      status: MANUAL_STATUSES.has(row.status) || row.status === 'charge_identified' ? row.status : 'planned',
      notes: row.notes,
    }
  }
}
