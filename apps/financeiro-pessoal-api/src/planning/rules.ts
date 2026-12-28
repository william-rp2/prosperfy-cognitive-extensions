import { fold } from '../finance/cardDetail.js'
import type { FinanceDb } from '../finance/db.js'
import type { BudgetService } from './budget.js'
import {
  type Actor,
  PlanningError,
  addMonths,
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
  optionalMoney,
  requireMonth,
  requiredText,
  text,
} from './common.js'
import { type LedgerEntry, type LedgerService, type TxSource, merchantKey } from './ledger.js'
import type { StructureService } from './structure.js'

export interface RuleConditions {
  merchantContains?: string
  descriptionContains?: string
  document?: string
  accountId?: string
  minAmount?: string
  maxAmount?: string
  exactAmount?: string
  flow?: 'expense' | 'income' | 'refund'
  currency?: string
  recurringOnly?: boolean
}

export interface RuleSuggestion {
  categoryId?: string
  areaId?: string
  budgetTemplateId?: string
  incomeSourceId?: string
}

interface RuleRow {
  id: string
  name: string
  priority: number
  conditions: string
  suggestion: string
  mode: 'suggest' | 'review'
  status: 'active' | 'inactive'
  hits: number
  version: number
  created_at: string
  updated_at: string
}

/** Marketplaces sell everything: one fixed category would be wrong. */
const MIXED_MERCHANTS = ['AMAZON', 'MERCADO LIVRE', 'MERCADOLIVRE', 'MERCADO PAGO', 'SHOPEE', 'ALIEXPRESS', 'MAGALU', 'MAGAZINE LUIZA', 'AMERICANAS', 'SHEIN']
const FEE_WORDS = ['JUROS', 'MULTA', 'TARIFA', 'ANUIDADE', 'ENCARGO', 'IOF ROTATIVO', 'MORA']

export const REVIEW_KINDS = [
  'uncategorized',
  'suggestion',
  'mixed_merchant',
  'duplicate_charge',
  'fee_or_interest',
  'price_change',
  'cancelled_service_charge',
  'unreconciled_income',
  'unplanned_expense',
  'amount_divergence',
] as const

export class RulesService {
  constructor(
    private readonly db: FinanceDb,
    private readonly structure: StructureService,
    private readonly ledger: LedgerService,
    private readonly budget: BudgetService,
  ) {}

  // ---------------- rules ----------------

  listRules(includeInactive = false) {
    const v3 = (this.db.prepare(`SELECT * FROM financial_rules ${includeInactive ? '' : "WHERE status = 'active'"} ORDER BY priority, name`).all() as RuleRow[]).map(row =>
      this.presentRule(row),
    )
    const legacy = (this.db.prepare('SELECT * FROM financial_merchant_rules ORDER BY pattern').all() as Array<{ id: string; pattern: string; category_id: string; scope: string }>).map(row => ({
      id: `legacy:${row.id}`,
      name: row.pattern,
      legacy: true,
      conditions: { merchantContains: row.pattern },
      suggestion: { category: this.structure.categoryRef(row.category_id) },
      status: 'active',
    }))
    return { rules: v3, legacyMerchantRules: legacy }
  }

  createRule(body: Record<string, unknown>, actor: Actor) {
    const conditions = this.conditions(body.conditions ?? body)
    const suggestion = this.suggestion(body.suggestion ?? body)
    const mode = oneOf(body.mode, ['suggest', 'review'] as const, 'mode', this.isMixed(conditions.merchantContains ?? '') ? 'review' : 'suggest')
    const id = newId('rul')
    const now = nowIso()
    return inTransaction(this.db, () => {
      this.db
        .prepare(
          `INSERT INTO financial_rules (id, name, priority, conditions, suggestion, mode, status, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?)`,
        )
        .run(
          id,
          text(body.name, 'name', 120) ?? conditions.merchantContains ?? conditions.descriptionContains ?? 'Regra',
          optionalInt(body.priority, 'priority', 1, 1000) ?? 100,
          JSON.stringify(conditions),
          JSON.stringify(suggestion),
          mode,
          now,
          now,
        )
      const created = this.requireRule(id)
      audit(this.db, actor, 'rule', id, 'create', null, created)
      return { rule: this.presentRule(created), preview: this.preview(created, 20) }
    })
  }

  updateRule(id: string, body: Record<string, unknown>, actor: Actor) {
    return inTransaction(this.db, () => {
      const before = this.requireRule(id)
      checkVersion(before, body.expectedVersion, 'A regra')
      const conditions = has(body, 'conditions') ? this.conditions(body.conditions) : JSON.parse(before.conditions)
      const suggestion = has(body, 'suggestion') ? this.suggestion(body.suggestion) : JSON.parse(before.suggestion)
      this.db
        .prepare(
          `UPDATE financial_rules SET name = ?, priority = ?, conditions = ?, suggestion = ?, mode = ?, status = ?, version = version + 1, updated_at = ? WHERE id = ?`,
        )
        .run(
          has(body, 'name') ? requiredText(body.name, 'name', 120) : before.name,
          has(body, 'priority') ? optionalInt(body.priority, 'priority', 1, 1000) ?? 100 : before.priority,
          JSON.stringify(conditions),
          JSON.stringify(suggestion),
          has(body, 'mode') ? oneOf(body.mode, ['suggest', 'review'] as const, 'mode') : before.mode,
          has(body, 'status') ? oneOf(body.status, ['active', 'inactive'] as const, 'status') : before.status,
          nowIso(),
          id,
        )
      const after = this.requireRule(id)
      audit(this.db, actor, 'rule', id, after.status !== before.status ? (after.status === 'inactive' ? 'deactivate' : 'activate') : 'update', before, after)
      return this.presentRule(after)
    })
  }

  deactivateRule(id: string, body: Record<string, unknown>, actor: Actor) {
    return this.updateRule(id, { ...body, status: 'inactive' }, actor)
  }

  /** What a rule would match now, without changing anything. */
  previewRule(id: string) {
    return this.preview(this.requireRule(id), 50)
  }

  // ---------------- review queue ----------------

  /**
   * Rebuilds the open review items for a month. Resolved and dismissed
   * items are remembered by dedupe key and never come back.
   */
  scan(month: string) {
    requireMonth(month)
    const entries = this.ledger.entries({ from: `${addMonths(month, -3)}-01`, to: `${month}-31` })
    const current = entries.filter(entry => entry.month === month)
    const rules = (this.db.prepare(`SELECT * FROM financial_rules WHERE status = 'active' ORDER BY priority, created_at`).all() as RuleRow[]).map(row => ({
      row,
      conditions: JSON.parse(row.conditions) as RuleConditions,
      suggestion: JSON.parse(row.suggestion) as RuleSuggestion,
    }))
    const recurring = this.recurringKeys(entries)
    let created = 0
    const add = (kind: string, entry: LedgerEntry | null, payload: Record<string, unknown>, dedupe: string, confidence: number | null, reference: string | null = null) => {
      const result = this.db
        .prepare(
          `INSERT OR IGNORE INTO financial_review_items (id, kind, transaction_id, transaction_src, reference_id, payload, confidence_bp, status, dedupe_key, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)`,
        )
        .run(newId('rev'), kind, entry?.transactionId ?? null, entry?.source ?? null, reference, JSON.stringify(payload), confidence, dedupe, nowIso(), nowIso())
      created += result.changes
    }

    const matched = new Set(
      (this.db.prepare(`SELECT transaction_src || ':' || transaction_id AS key FROM financial_budget_matches WHERE status = 'confirmed'`).all() as Array<{ key: string }>).map(row => row.key),
    )
    for (const entry of current) {
      if (entry.flow === 'ignored') continue
      const key = merchantKey(entry)
      const classified = entry.pieces.some(piece => piece.categoryId && piece.origin !== 'bank_category')
      const ruleHit = rules.find(rule => this.matches(rule.conditions, entry, recurring))
      if (!classified) {
        if (this.isMixed(key)) {
          add('mixed_merchant', entry, { reason: 'Marketplace: pode ser pessoal ou de qualquer projeto. Classifique ou divida.' }, `mixed:${entry.source}:${entry.transactionId}`, null)
        } else if (ruleHit && ruleHit.row.mode === 'suggest') {
          add(
            'suggestion',
            entry,
            { ruleId: ruleHit.row.id, rule: ruleHit.row.name, suggestion: this.presentSuggestion(ruleHit.suggestion) },
            `sugg:${entry.source}:${entry.transactionId}:${ruleHit.row.id}`,
            8500,
          )
        } else if (ruleHit) {
          add('mixed_merchant', entry, { ruleId: ruleHit.row.id, reason: 'A regra pede revisão humana.' }, `rulerev:${entry.source}:${entry.transactionId}`, null)
        } else {
          const learned = this.learnedSuggestion(key)
          if (learned) {
            add('suggestion', entry, { learnedFrom: learned.count, suggestion: this.presentSuggestion(learned) }, `learn:${entry.source}:${entry.transactionId}`, learned.confidence)
          } else {
            add('uncategorized', entry, {}, `uncat:${entry.source}:${entry.transactionId}`, null)
          }
        }
      }
      if (entry.flow === 'expense' && FEE_WORDS.some(word => fold(`${entry.description ?? ''}`).includes(word))) {
        add('fee_or_interest', entry, { reason: 'Juros, tarifa, multa ou anuidade.' }, `fee:${entry.source}:${entry.transactionId}`, null)
      }
      if (entry.flow === 'expense' && !matched.has(`${entry.source}:${entry.transactionId}`) && entry.amountCents >= 5000) {
        const planned = this.plannedCandidate(entry)
        if (!planned) add('unplanned_expense', entry, { reason: 'Despesa sem item de orçamento correspondente.' }, `unpl:${entry.source}:${entry.transactionId}`, null)
        else if (planned.diff !== 0) {
          add(
            'amount_divergence',
            entry,
            { budgetItemId: planned.id, item: planned.name, planned: money(planned.planned), charged: money(entry.amountCents) },
            `div:${entry.source}:${entry.transactionId}:${planned.id}`,
            null,
            planned.id,
          )
        }
      }
    }

    // Duplicates: same merchant, same value, same account, within 3 days.
    const expenses = current.filter(entry => entry.flow === 'expense' && !entry.totalInstallments)
    for (let i = 0; i < expenses.length; i += 1) {
      for (let j = i + 1; j < expenses.length; j += 1) {
        const a = expenses[i]
        const b = expenses[j]
        if (a.accountId !== b.accountId || a.amountCents !== b.amountCents || merchantKey(a) !== merchantKey(b)) continue
        if (Math.abs(Date.parse(a.date) - Date.parse(b.date)) > 3 * 86400000) continue
        add('duplicate_charge', b, { otherTransactionId: a.transactionId, date: a.date, amount: money(a.amountCents) }, `dup:${[a.transactionId, b.transactionId].sort().join(':')}`, null)
      }
    }

    // Price changes and charges of cancelled services, from recurring merchants.
    const cancelled = this.db
      .prepare(`SELECT id, name, end_month FROM financial_budget_templates WHERE status = 'cancelled'`)
      .all() as Array<{ id: string; name: string; end_month: string | null }>
    for (const entry of current.filter(item => item.flow === 'expense')) {
      const key = merchantKey(entry)
      const history = recurring.get(key)
      if (history && history.previous && history.previous !== entry.amountCents && history.months >= 2) {
        add(
          'price_change',
          entry,
          { before: money(history.previous), now: money(entry.amountCents), merchant: entry.merchant ?? entry.description },
          `price:${key}:${month}`,
          null,
        )
      }
      const service = cancelled.find(row => key.length >= 4 && fold(row.name).split(/\s+/).some(token => token.length >= 4 && key.includes(token)))
      if (service && (!service.end_month || entry.month > service.end_month)) {
        add('cancelled_service_charge', entry, { templateId: service.id, service: service.name, cancelledAfter: service.end_month }, `cxl:${entry.source}:${entry.transactionId}`, null, service.id)
      }
    }

    // Income that arrived and is not reconciled.
    const reconciled = new Set(
      (this.db.prepare(`SELECT transaction_src || ':' || transaction_id AS key FROM financial_income_receipts WHERE transaction_id IS NOT NULL`).all() as Array<{ key: string }>).map(row => row.key),
    )
    for (const entry of current.filter(item => item.flow === 'income')) {
      if (!reconciled.has(`${entry.source}:${entry.transactionId}`)) add('unreconciled_income', entry, {}, `inc:${entry.source}:${entry.transactionId}`, null)
    }
    return { month, created, pending: this.countPending() }
  }

  listReview(filters: { kind?: string; status?: string; limit?: number; month?: string }) {
    if (filters.month) this.scan(filters.month)
    const conditions = ['status = @status']
    const params: Record<string, unknown> = { status: filters.status ?? 'pending', limit: Math.min(Math.max(filters.limit ?? 100, 1), 500) }
    if (filters.kind) {
      conditions.push('kind = @kind')
      params.kind = oneOf(filters.kind, REVIEW_KINDS, 'kind')
    }
    const rows = this.db
      .prepare(`SELECT * FROM financial_review_items WHERE ${conditions.join(' AND ')} ORDER BY created_at DESC LIMIT @limit`)
      .all(params) as Array<Record<string, any>>
    return {
      items: rows.map(row => {
        let transaction: unknown = null
        if (row.transaction_id) {
          try {
            transaction = this.ledger.presentEntry(this.ledger.entry(row.transaction_src as TxSource, row.transaction_id))
          } catch {
            transaction = { transactionId: row.transaction_id, missing: true }
          }
        }
        return {
          id: row.id,
          kind: row.kind,
          status: row.status,
          confidence: row.confidence_bp === null ? null : Math.round(row.confidence_bp / 100),
          details: JSON.parse(row.payload),
          transaction,
          resolution: row.resolution ? JSON.parse(row.resolution) : null,
          createdAt: row.created_at,
        }
      }),
      counts: this.countsByKind(),
    }
  }

  /**
   * Resolves a review item. action:
   *  accept   - apply the suggestion (and remember it)
   *  classify - classify/split with the pieces given
   *  match    - link to a budget item
   *  dismiss  - not a problem; never raised again
   */
  resolve(id: string, body: Record<string, unknown>, actor: Actor) {
    return inTransaction(this.db, () => {
      const row = this.db.prepare('SELECT * FROM financial_review_items WHERE id = ?').get(id) as Record<string, any> | undefined
      if (!row) throw new PlanningError(404, 'review_item_not_found', 'Item de revisão não encontrado.')
      if (row.status !== 'pending') throw new PlanningError(409, 'review_item_closed', 'Este item já foi resolvido.')
      const action = oneOf(body.action, ['accept', 'classify', 'match', 'dismiss'] as const, 'action')
      const payload = JSON.parse(row.payload)
      let result: unknown = null
      if (action === 'accept') {
        const suggestion = payload.suggestion as { category?: { id: string } | null; area?: { id: string } | null } | undefined
        if (!suggestion?.category?.id && !suggestion?.area?.id) throw invalid('action', 'este item não tem sugestão para aceitar.')
        result = this.ledger.classify(row.transaction_src, row.transaction_id, [{ categoryId: suggestion.category?.id, areaId: suggestion.area?.id }], actor, 'review_accept')
        if (payload.ruleId) this.db.prepare('UPDATE financial_rules SET hits = hits + 1 WHERE id = ?').run(payload.ruleId)
      } else if (action === 'classify') {
        const pieces = Array.isArray(body.pieces) ? (body.pieces as Array<Record<string, unknown>>) : [{ categoryId: body.categoryId, areaId: body.areaId }]
        result = this.ledger.classify(row.transaction_src, row.transaction_id, pieces, actor, 'review')
      } else if (action === 'match') {
        result = this.budget.matchTransaction(requiredText(body.budgetItemId, 'budgetItemId'), { source: row.transaction_src, transactionId: row.transaction_id, amount: body.amount }, actor)
      }
      const resolution = { action, by: `${actor.origin}:${actor.actor}`, at: nowIso(), note: text(body.note, 'note', 500) }
      this.db
        .prepare(`UPDATE financial_review_items SET status = ?, resolution = ?, updated_at = ? WHERE id = ?`)
        .run(action === 'dismiss' ? 'dismissed' : 'resolved', JSON.stringify(resolution), nowIso(), id)
      audit(this.db, actor, 'review_item', id, action, { kind: row.kind, status: row.status }, resolution)
      return { id, status: action === 'dismiss' ? 'dismissed' : 'resolved', result }
    })
  }

  /** Classifies many transactions at once with one category/area. */
  bulkClassify(body: Record<string, unknown>, actor: Actor) {
    const items = Array.isArray(body.transactions) ? (body.transactions as Array<Record<string, unknown>>) : []
    if (items.length === 0 || items.length > 200) throw invalid('transactions', 'precisa de 1 a 200 transações.')
    const categoryId = text(body.categoryId, 'categoryId')
    const areaId = text(body.areaId, 'areaId')
    if (!categoryId && !areaId) throw invalid('categoryId', 'ou areaId é obrigatório.')
    const done: string[] = []
    const failed: Array<{ transactionId: string; error: string }> = []
    for (const item of items) {
      const source = oneOf(item.source, ['pluggy', 'manual'] as const, 'source', 'pluggy') as TxSource
      const transactionId = requiredText(item.transactionId, 'transactionId')
      try {
        this.ledger.classify(source, transactionId, [{ categoryId, areaId }], actor, 'bulk')
        this.db
          .prepare(
            `UPDATE financial_review_items SET status = 'resolved', resolution = ?, updated_at = ?
              WHERE transaction_src = ? AND transaction_id = ? AND status = 'pending' AND kind IN ('uncategorized', 'suggestion', 'mixed_merchant')`,
          )
          .run(JSON.stringify({ action: 'bulk', by: `${actor.origin}:${actor.actor}` }), nowIso(), source, transactionId)
        done.push(transactionId)
      } catch (error) {
        failed.push({ transactionId, error: error instanceof Error ? error.message : String(error) })
      }
    }
    return { classified: done.length, failed }
  }

  // ---------------- internals ----------------

  private requireRule(id: string) {
    const row = this.db.prepare('SELECT * FROM financial_rules WHERE id = ?').get(id) as RuleRow | undefined
    if (!row) throw new PlanningError(404, 'rule_not_found', 'Regra não encontrada.')
    return row
  }

  private preview(row: RuleRow, limit: number) {
    const conditions = JSON.parse(row.conditions) as RuleConditions
    const entries = this.ledger.entries({ from: `${addMonths(new Date().toISOString().slice(0, 7), -6)}-01` })
    const recurring = this.recurringKeys(entries)
    const hits = entries.filter(entry => entry.flow !== 'ignored' && this.matches(conditions, entry, recurring))
    return { matches: hits.length, sample: hits.slice(-limit).map(entry => this.ledger.presentEntry(entry)) }
  }

  private matches(conditions: RuleConditions, entry: LedgerEntry, recurring: Map<string, { months: number; previous: number | null }>) {
    const haystackMerchant = fold(`${entry.merchant ?? ''}`) || fold(entry.description ?? '')
    const haystackDescription = fold(entry.description ?? '')
    if (conditions.merchantContains && !haystackMerchant.includes(fold(conditions.merchantContains)) && !haystackDescription.includes(fold(conditions.merchantContains))) return false
    if (conditions.descriptionContains && !haystackDescription.includes(fold(conditions.descriptionContains))) return false
    if (conditions.document && !haystackDescription.replace(/\D/g, '').includes(conditions.document.replace(/\D/g, ''))) return false
    if (conditions.accountId && entry.accountId !== conditions.accountId) return false
    if (conditions.flow && entry.flow !== conditions.flow) return false
    if (conditions.currency && (entry.currency ?? '').toUpperCase() !== conditions.currency.toUpperCase()) return false
    const amount = Math.abs(entry.amountCents)
    const exact = optionalMoney(conditions.exactAmount)
    const min = optionalMoney(conditions.minAmount)
    const max = optionalMoney(conditions.maxAmount)
    if (exact !== null && amount !== exact) return false
    if (min !== null && amount < min) return false
    if (max !== null && amount > max) return false
    if (conditions.recurringOnly && (recurring.get(merchantKey(entry))?.months ?? 0) < 2) return false
    return true
  }

  /** Merchant -> months seen and the last different amount, from up to 3 months back. */
  private recurringKeys(entries: LedgerEntry[]) {
    const map = new Map<string, { months: number; previous: number | null; seen: Set<string>; last: { month: string; amount: number } | null }>()
    for (const entry of entries.filter(item => item.flow === 'expense' && !item.totalInstallments)) {
      const key = merchantKey(entry)
      if (key.length < 4) continue
      const bucket = map.get(key) ?? { months: 0, previous: null, seen: new Set<string>(), last: null }
      bucket.seen.add(entry.month)
      bucket.months = bucket.seen.size
      if (bucket.last && bucket.last.month < entry.month) bucket.previous = bucket.last.amount
      if (!bucket.last || bucket.last.month < entry.month) bucket.last = { month: entry.month, amount: entry.amountCents }
      map.set(key, bucket)
    }
    return map as unknown as Map<string, { months: number; previous: number | null }>
  }

  /** Learns from approved classifications of the same merchant. */
  private learnedSuggestion(key: string): (RuleSuggestion & { count: number; confidence: number }) | null {
    if (key.length < 4 || this.isMixed(key)) return null
    const rows = this.db
      .prepare(
        `SELECT a.category_id, a.area_id, t.merchant_original, t.description FROM financial_tx_allocations a
           JOIN financial_transactions t ON t.pluggy_transaction_id = a.transaction_id AND a.transaction_src = 'pluggy'
          WHERE a.share_bp = 10000 AND a.category_id IS NOT NULL`,
      )
      .all() as Array<{ category_id: string; area_id: string | null; merchant_original: string | null; description: string | null }>
    const same = rows.filter(row => fold(row.merchant_original || row.description || '') === key)
    if (same.length === 0) return null
    const votes = new Map<string, { categoryId: string; areaId: string | null; n: number }>()
    for (const row of same) {
      const vote = votes.get(`${row.category_id}|${row.area_id}`) ?? { categoryId: row.category_id, areaId: row.area_id, n: 0 }
      vote.n += 1
      votes.set(`${row.category_id}|${row.area_id}`, vote)
    }
    const best = [...votes.values()].sort((a, b) => b.n - a.n)[0]
    const confidence = Math.round((best.n / same.length) * Math.min(1, 0.6 + same.length * 0.1) * 10000)
    return { categoryId: best.categoryId, areaId: best.areaId ?? undefined, count: same.length, confidence }
  }

  private plannedCandidate(entry: LedgerEntry) {
    const key = merchantKey(entry)
    const items = this.db
      .prepare(`SELECT id, name, planned_cents FROM financial_budget_items WHERE month = ? AND status <> 'cancelled'`)
      .all(entry.month) as Array<{ id: string; name: string; planned_cents: number }>
    const hit = items.find(item => fold(item.name).split(/\s+/).some(token => token.length >= 4 && key.includes(token)))
    return hit ? { ...hit, planned: hit.planned_cents, diff: entry.amountCents - hit.planned_cents } : null
  }

  private isMixed(key: string) {
    const folded = fold(key)
    return MIXED_MERCHANTS.some(name => folded.includes(name))
  }

  private conditions(raw: unknown): RuleConditions {
    if (!raw || typeof raw !== 'object') throw invalid('conditions', 'é obrigatório.')
    const body = raw as Record<string, unknown>
    const out: RuleConditions = {}
    const merchant = text(body.merchantContains ?? body.merchant, 'merchantContains', 120)
    if (merchant) {
      if (fold(merchant).length < 3) throw invalid('merchantContains', 'precisa de pelo menos 3 letras.')
      out.merchantContains = merchant
    }
    const description = text(body.descriptionContains, 'descriptionContains', 120)
    if (description) out.descriptionContains = description
    const document = text(body.document, 'document', 20)
    if (document) out.document = document
    const account = text(body.accountId, 'accountId', 120)
    if (account) out.accountId = account
    for (const key of ['minAmount', 'maxAmount', 'exactAmount'] as const) {
      const value = optionalMoney(body[key], key)
      if (value !== null) out[key] = money(value)!
    }
    if (body.flow) out.flow = oneOf(body.flow, ['expense', 'income', 'refund'] as const, 'flow')
    const currency = text(body.currency, 'currency', 3)
    if (currency) out.currency = currency.toUpperCase()
    if (body.recurringOnly === true || body.recurringOnly === 'true' || body.recurringOnly === 1) out.recurringOnly = true
    if (!out.merchantContains && !out.descriptionContains && !out.document && !out.accountId && out.exactAmount === undefined) {
      throw invalid('conditions', 'precisa de estabelecimento, descrição, documento, conta ou valor exato.')
    }
    return out
  }

  private suggestion(raw: unknown): RuleSuggestion {
    if (!raw || typeof raw !== 'object') throw invalid('suggestion', 'é obrigatório.')
    const body = raw as Record<string, unknown>
    const out: RuleSuggestion = {}
    const categoryId = text(body.categoryId, 'categoryId')
    if (categoryId) out.categoryId = this.structure.requireCategory(categoryId).id
    const areaId = text(body.areaId, 'areaId')
    if (areaId) out.areaId = this.structure.requireArea(areaId).id
    const templateId = text(body.budgetTemplateId, 'budgetTemplateId')
    if (templateId) out.budgetTemplateId = this.budget.requireTemplate(templateId).id
    const sourceId = text(body.incomeSourceId, 'incomeSourceId')
    if (sourceId) out.incomeSourceId = sourceId
    if (!out.categoryId && !out.areaId && !out.budgetTemplateId && !out.incomeSourceId) throw invalid('suggestion', 'precisa sugerir categoria, área, despesa ou fonte.')
    return out
  }

  private presentSuggestion(suggestion: RuleSuggestion) {
    return {
      category: this.structure.categoryRef(suggestion.categoryId ?? null),
      area: this.structure.areaRef(suggestion.areaId ?? (suggestion.categoryId ? this.structure.getCategory(suggestion.categoryId)?.area_id ?? null : null)),
      budgetTemplateId: suggestion.budgetTemplateId ?? null,
      incomeSourceId: suggestion.incomeSourceId ?? null,
    }
  }

  private presentRule(row: RuleRow) {
    return {
      id: row.id,
      name: row.name,
      priority: row.priority,
      conditions: JSON.parse(row.conditions),
      suggestion: this.presentSuggestion(JSON.parse(row.suggestion)),
      mode: row.mode,
      status: row.status,
      hits: row.hits,
      version: row.version,
      updatedAt: row.updated_at,
    }
  }

  private countPending() {
    return (this.db.prepare(`SELECT count(*) AS n FROM financial_review_items WHERE status = 'pending'`).get() as { n: number }).n
  }

  private countsByKind() {
    const rows = this.db.prepare(`SELECT kind, count(*) AS n FROM financial_review_items WHERE status = 'pending' GROUP BY kind`).all() as Array<{ kind: string; n: number }>
    return Object.fromEntries(rows.map(row => [row.kind, row.n]))
  }
}
