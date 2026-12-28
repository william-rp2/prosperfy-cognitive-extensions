import type { FinanceDb } from '../finance/db.js'
import { BudgetService } from './budget.js'
import { requireMonth } from './common.js'
import { FundingService } from './funding.js'
import { GoalsService } from './goals.js'
import { PlanImporter } from './importer.js'
import { IncomeService } from './income.js'
import { LedgerService } from './ledger.js'
import { OverviewService } from './overview.js'
import { RulesService } from './rules.js'
import { StructureService } from './structure.js'

export interface PlanningServices {
  structure: StructureService
  ledger: LedgerService
  budget: BudgetService
  income: IncomeService
  funding: FundingService
  rules: RulesService
  goals: GoalsService
  overview: OverviewService
  importer: PlanImporter
  transactionsView(filters: { month?: string; accountId?: string; areaId?: string; onlyUnclassified?: boolean; flow?: string }): unknown
}

/** One place that builds the planning services, shared by the API routes and the tests. */
export function createPlanningServices(db: FinanceDb): PlanningServices {
  const structure = new StructureService(db)
  const ledger = new LedgerService(db, structure)
  const budget = new BudgetService(db, structure, ledger)
  const income = new IncomeService(db, structure, ledger)
  const funding = new FundingService(db, budget, income)
  const rules = new RulesService(db, structure, ledger, budget)
  const goals = new GoalsService(db, structure, budget)
  const overview = new OverviewService(db, structure, ledger, budget, income, funding, goals)
  goals.useOverview(filters => overview.month(filters))
  const importer = new PlanImporter(db, structure, budget, income, funding)

  return {
    structure,
    ledger,
    budget,
    income,
    funding,
    rules,
    goals,
    overview,
    importer,
    transactionsView(filters) {
      const month = requireMonth(filters.month)
      const areas = filters.areaId ? new Set(structure.areaSubtree(filters.areaId)) : null
      let entries = ledger.entries({ month, accountId: filters.accountId })
      if (filters.flow) entries = entries.filter(entry => entry.flow === filters.flow)
      if (areas) entries = entries.filter(entry => entry.pieces.some(piece => piece.areaId && areas.has(piece.areaId)))
      if (filters.onlyUnclassified) {
        entries = entries.filter(entry => entry.flow !== 'ignored' && !entry.pieces.some(piece => piece.categoryId && piece.origin !== 'bank_category'))
      }
      return { month, count: entries.length, transactions: entries.map(entry => ledger.presentEntry(entry)) }
    },
  }
}
