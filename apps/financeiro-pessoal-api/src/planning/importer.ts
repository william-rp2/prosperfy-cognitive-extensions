import type { FinanceDb } from '../finance/db.js'
import type { BudgetService } from './budget.js'
import { type Actor, PlanningError, invalid, requireMonth, requiredText, text } from './common.js'
import type { FundingService } from './funding.js'
import type { IncomeService } from './income.js'
import type { StructureService } from './structure.js'

class DryRun extends Error {
  constructor(readonly report: ImportReport) {
    super('dry run')
  }
}

interface ImportReport {
  importKey: string
  dryRun: boolean
  applied: boolean
  created: Record<string, number>
  deduplicated: Record<string, number>
  issues: Array<{ section: string; key: string; field?: string; message: string }>
  refs: Record<string, string>
}

const RECURRING = new Set(['monthly', 'bimonthly', 'quarterly', 'semiannual', 'yearly', 'installments'])

/**
 * Imports a whole plan (areas, categories, expenses, incomes, fundings)
 * in one call. Every row has a key; the key plus importKey is stored, so
 * running the same plan again creates nothing new.
 *
 * dryRun runs everything inside a transaction and rolls it back: the
 * report is exactly what a real run would do. A real run with issues is
 * refused unless allowPartial is set.
 */
export class PlanImporter {
  constructor(
    private readonly db: FinanceDb,
    private readonly structure: StructureService,
    private readonly budget: BudgetService,
    private readonly income: IncomeService,
    private readonly funding: FundingService,
  ) {}

  run(body: Record<string, unknown>, actor: Actor): ImportReport {
    const importKey = requiredText(body.importKey, 'importKey', 80)
    const dryRun = body.dryRun !== false && body.dryRun !== 'false' && body.dryRun !== 0
    const allowPartial = body.allowPartial === true
    const report: ImportReport = { importKey, dryRun, applied: false, created: {}, deduplicated: {}, issues: [], refs: {} }
    const sections = ['areas', 'categories', 'expenses', 'incomes', 'fundings'] as const
    let total = 0
    for (const section of sections) {
      const rows = body[section]
      if (rows !== undefined && !Array.isArray(rows)) throw invalid(section, 'precisa ser uma lista.')
      total += Array.isArray(rows) ? rows.length : 0
    }
    if (total === 0) throw invalid('plano', 'não tem nenhuma linha.')
    if (total > 2000) throw invalid('plano', 'aceita até 2000 linhas por chamada.')

    try {
      this.db.transaction(() => {
        this.areas(asRows(body.areas), report, actor)
        this.categories(asRows(body.categories), report, actor)
        this.expenses(asRows(body.expenses), report, actor)
        this.incomes(asRows(body.incomes), report, actor)
        this.fundings(asRows(body.fundings), report, actor)
        if (dryRun) throw new DryRun(report)
        if (report.issues.length && !allowPartial) throw new DryRun(report)
      })()
      report.applied = true
      return report
    } catch (error) {
      if (error instanceof DryRun) {
        if (!dryRun) {
          throw new PlanningError(422, 'import_has_issues', `O plano tem ${report.issues.length} problema(s) e nada foi gravado. Corrija ou mande allowPartial.`, report)
        }
        return report
      }
      throw error
    }
  }

  private areas(rows: Array<Record<string, unknown>>, report: ImportReport, actor: Actor) {
    for (const row of rows) {
      const key = rowKey(row, 'areas', report)
      if (!key) continue
      this.attempt('areas', key, report, () => {
        const name = requiredText(row.name, 'name', 80)
        const parentId = row.parent ? this.resolveArea(String(row.parent), report) : null
        const existing = this.db
          .prepare(`SELECT id FROM financial_areas WHERE coalesce(parent_id, '') = ? AND lower(name) = lower(?) AND status = 'active'`)
          .get(parentId ?? '', name) as { id: string } | undefined
        if (existing) {
          bump(report.deduplicated, 'areas')
          report.refs[`area:${key}`] = existing.id
          return
        }
        const created = this.structure.createArea({ name, parentId, kind: row.kind, color: row.color, icon: row.icon, description: row.description }, actor)
        bump(report.created, 'areas')
        report.refs[`area:${key}`] = created.id
      })
    }
  }

  private categories(rows: Array<Record<string, unknown>>, report: ImportReport, actor: Actor) {
    for (const row of rows) {
      const key = rowKey(row, 'categories', report)
      if (!key) continue
      this.attempt('categories', key, report, () => {
        const path = splitPath(requiredText(row.path ?? row.name, 'path', 300))
        const areaId = row.area ? this.resolveArea(String(row.area), report) : null
        const before = this.countCategories()
        const category = this.structure.ensureCategoryPath(path, { areaId, kind: typeof row.kind === 'string' ? row.kind : undefined }, actor)
        const added = this.countCategories() - before
        if (added > 0) bump(report.created, 'categories', added)
        else bump(report.deduplicated, 'categories')
        report.refs[`category:${key}`] = category.id
      })
    }
  }

  private expenses(rows: Array<Record<string, unknown>>, report: ImportReport, actor: Actor) {
    for (const row of rows) {
      const key = rowKey(row, 'expenses', report)
      if (!key) continue
      this.attempt('expenses', key, report, () => {
        const externalKey = `${report.importKey}:expense:${key}`
        const categoryId = row.category ? this.resolveCategory(String(row.category), report, actor, 'expense') : null
        const areaId = row.area ? this.resolveArea(String(row.area), report) : null
        const periodicity = typeof row.periodicity === 'string' ? row.periodicity : 'once'
        if (RECURRING.has(periodicity)) {
          const result = this.budget.createTemplate(
            {
              externalKey,
              name: row.name,
              categoryId,
              areaId,
              amount: row.amount,
              totalAmount: row.totalAmount,
              periodicity,
              totalInstallments: row.totalInstallments,
              dueDay: row.dueDay,
              startMonth: row.startMonth ?? row.month,
              endMonth: row.endMonth,
              generateUntil: row.generateUntil,
              priority: row.priority,
              nature: row.nature,
              responsible: row.responsible,
              paymentMethod: row.paymentMethod,
              cardLabel: row.cardLabel,
              notes: row.notes,
            },
            actor,
          )
          bump((result as { deduplicated?: boolean }).deduplicated ? report.deduplicated : report.created, 'recurringExpenses')
          const month = requireMonth(row.month ?? row.startMonth, 'month')
          const first = this.db.prepare('SELECT id FROM financial_budget_items WHERE template_id = ? AND month = ?').get(result.template.id, month) as { id: string } | undefined
          report.refs[`expense:${key}`] = first?.id ?? ''
          report.refs[`template:${key}`] = result.template.id
          return
        }
        const result = this.budget.createItem(
          {
            externalKey,
            month: row.month,
            name: row.name,
            categoryId,
            areaId,
            amount: row.amount,
            dueDate: row.dueDate,
            priority: row.priority,
            nature: row.nature,
            responsible: row.responsible,
            paymentMethod: row.paymentMethod,
            status: row.status,
            notes: row.notes,
          },
          actor,
        )
        bump((result as { deduplicated?: boolean }).deduplicated ? report.deduplicated : report.created, 'expenses')
        report.refs[`expense:${key}`] = result.id
      })
    }
  }

  private incomes(rows: Array<Record<string, unknown>>, report: ImportReport, actor: Actor) {
    for (const row of rows) {
      const key = rowKey(row, 'incomes', report)
      if (!key) continue
      this.attempt('incomes', key, report, () => {
        const externalKey = `${report.importKey}:income:${key}`
        const categoryId = row.category ? this.resolveCategory(String(row.category), report, actor, 'income') : null
        const areaId = row.area ? this.resolveArea(String(row.area), report) : null
        const periodicity = typeof row.periodicity === 'string' ? row.periodicity : 'once'
        if (RECURRING.has(periodicity)) {
          const result = this.income.createSource(
            {
              externalKey,
              name: row.name,
              kind: row.kind,
              categoryId,
              areaId,
              amount: row.amount,
              periodicity,
              totalInstallments: row.totalInstallments,
              expectedDay: row.expectedDay,
              startMonth: row.startMonth ?? row.month,
              endMonth: row.endMonth,
              generateUntil: row.generateUntil,
              restrictions: row.restrictions,
              initialStatus: row.status,
              notes: row.notes,
            },
            actor,
          )
          bump((result as { deduplicated?: boolean }).deduplicated ? report.deduplicated : report.created, 'incomeSources')
          const month = requireMonth(row.month ?? row.startMonth, 'month')
          const first = this.db.prepare('SELECT id FROM financial_expected_incomes WHERE source_id = ? AND month = ?').get(result.source.id, month) as { id: string } | undefined
          report.refs[`income:${key}`] = first?.id ?? ''
          report.refs[`source:${key}`] = result.source.id
          return
        }
        const result = this.income.createExpected(
          {
            externalKey,
            month: row.month,
            name: row.name,
            amount: row.amount,
            expectedDate: row.expectedDate,
            status: row.status,
            categoryId,
            areaId,
            notes: row.notes,
          },
          actor,
        )
        bump((result as { deduplicated?: boolean }).deduplicated ? report.deduplicated : report.created, 'incomes')
        report.refs[`income:${key}`] = result.id
      })
    }
  }

  private fundings(rows: Array<Record<string, unknown>>, report: ImportReport, actor: Actor) {
    for (const row of rows) {
      const key = rowKey(row, 'fundings', report)
      if (!key) continue
      this.attempt('fundings', key, report, () => {
        const incomeId = report.refs[`income:${requiredText(row.income, 'income')}`] || text(row.incomeId, 'incomeId')
        const expenseId = report.refs[`expense:${requiredText(row.expense, 'expense')}`] || text(row.expenseId, 'expenseId')
        if (!incomeId) throw invalid('income', `não corresponde a nenhuma receita deste plano (${row.income}).`)
        if (!expenseId) throw invalid('expense', `não corresponde a nenhuma despesa deste plano (${row.expense}).`)
        const result = this.funding.create(
          { externalKey: `${report.importKey}:funding:${key}`, expectedIncomeId: incomeId, budgetItemId: expenseId, amount: row.amount, percent: row.percent, priority: row.priority, notes: row.notes },
          actor,
        )
        bump((result as { deduplicated?: boolean }).deduplicated ? report.deduplicated : report.created, 'fundings')
      })
    }
  }

  /** Each row in its own savepoint: one bad row is reported without spoiling the others. */
  private attempt(section: string, key: string, report: ImportReport, work: () => void) {
    try {
      this.db.transaction(work)()
    } catch (error) {
      if (error instanceof DryRun) throw error
      const field = error instanceof PlanningError ? ((error.details as { field?: string } | undefined)?.field ?? undefined) : undefined
      report.issues.push({ section, key, field, message: error instanceof Error ? error.message : String(error) })
    }
  }

  private resolveArea(ref: string, report: ImportReport): string {
    if (report.refs[`area:${ref}`]) return report.refs[`area:${ref}`]
    if (this.structure.getArea(ref)) return ref
    const path = splitPath(ref)
    let parent: string | null = null
    for (const name of path) {
      const row = this.db
        .prepare(`SELECT id FROM financial_areas WHERE coalesce(parent_id, '') = ? AND lower(name) = lower(?) AND status = 'active'`)
        .get(parent ?? '', name) as { id: string } | undefined
      if (!row) throw invalid('area', `"${ref}" não existe. Inclua em areas[] ou use um id.`)
      parent = row.id
    }
    return parent!
  }

  private resolveCategory(ref: string, report: ImportReport, actor: Actor, kind: string): string {
    if (report.refs[`category:${ref}`]) return report.refs[`category:${ref}`]
    if (this.structure.getCategory(ref)) return ref
    const created = this.structure.ensureCategoryPath(splitPath(ref), { kind }, actor)
    report.refs[`category:${ref}`] = created.id
    return created.id
  }

  private countCategories() {
    return (this.db.prepare('SELECT count(*) AS n FROM financial_categories').get() as { n: number }).n
  }
}

function asRows(value: unknown): Array<Record<string, unknown>> {
  return Array.isArray(value) ? (value.filter(item => item && typeof item === 'object') as Array<Record<string, unknown>>) : []
}

function rowKey(row: Record<string, unknown>, section: string, report: ImportReport) {
  const key = typeof row.key === 'string' && row.key.trim() ? row.key.trim() : typeof row.key === 'number' ? String(row.key) : ''
  if (!key) {
    report.issues.push({ section, key: '?', field: 'key', message: 'Cada linha precisa de key (única no plano).' })
    return null
  }
  return key
}

function splitPath(path: string) {
  return path
    .split('>')
    .map(part => part.trim())
    .filter(Boolean)
}

function bump(target: Record<string, number>, key: string, by = 1) {
  target[key] = (target[key] ?? 0) + by
}
