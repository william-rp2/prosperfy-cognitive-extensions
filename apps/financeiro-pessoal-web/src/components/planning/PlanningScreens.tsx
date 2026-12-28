import { AlertTriangle, CheckCircle2, ChevronLeft, ChevronRight, Info, RefreshCw, ShieldAlert } from 'lucide-react'
import { useCallback, useEffect, useMemo, useState } from 'react'

import {
  REVIEW_LABELS,
  brl,
  cents,
  currentMonth,
  planningApi,
  shiftMonth,
  type Area,
  type BusinessOverview,
  type Coverage,
  type FundsByIncome,
  type MonthOverview,
  type ReviewItem,
} from '../../api/planning'
import { Button } from '../ui/button'
import { Card } from '../ui/card'

const MONTHS = ['janeiro', 'fevereiro', 'março', 'abril', 'maio', 'junho', 'julho', 'agosto', 'setembro', 'outubro', 'novembro', 'dezembro']

function monthLabel(month: string) {
  const [year, mon] = month.split('-').map(Number)
  return `${MONTHS[mon - 1]} de ${year}`
}

function useLoad<T>(load: () => Promise<T>, deps: unknown[]) {
  const [data, setData] = useState<T | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const run = useCallback(() => {
    setLoading(true)
    setError(null)
    load()
      .then(setData)
      .catch((err: unknown) => setError(err instanceof Error ? err.message : String(err)))
      .finally(() => setLoading(false))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps)
  useEffect(run, [run])
  return { data, error, loading, reload: run }
}

function MonthPicker({ month, onChange }: { month: string; onChange: (m: string) => void }) {
  return (
    <div className="flex items-center gap-2" aria-label="Escolher mês">
      <Button variant="secondary" size="icon" aria-label="Mês anterior" onClick={() => onChange(shiftMonth(month, -1))}>
        <ChevronLeft className="h-4 w-4" />
      </Button>
      <span className="min-w-40 text-center text-sm font-semibold capitalize text-[#341539]">{monthLabel(month)}</span>
      <Button variant="secondary" size="icon" aria-label="Próximo mês" onClick={() => onChange(shiftMonth(month, 1))}>
        <ChevronRight className="h-4 w-4" />
      </Button>
    </div>
  )
}

function AreaPicker({ areas, value, onChange, onlyBusiness = false }: { areas: Area[]; value: string; onChange: (id: string) => void; onlyBusiness?: boolean }) {
  const options = areas.filter(area => !onlyBusiness || area.kind !== 'personal')
  return (
    <select
      className="h-10 rounded-xl border border-[#eadfec] bg-white px-3 text-sm text-[#341539]"
      value={value}
      onChange={event => onChange(event.target.value)}
      aria-label="Área"
    >
      {!onlyBusiness && <option value="">Tudo (consolidado)</option>}
      {options.map(area => (
        <option key={area.id} value={area.id}>
          {area.path}
        </option>
      ))}
    </select>
  )
}

function State({ loading, error, onRetry }: { loading: boolean; error: string | null; onRetry: () => void }) {
  if (loading) return <p className="text-sm text-[#6d5872]">Carregando…</p>
  if (error)
    return (
      <Card className="flex items-center justify-between gap-4 border-rose-100 bg-rose-50/80">
        <p className="text-sm text-rose-700">{error}</p>
        <Button variant="secondary" onClick={onRetry}>
          <RefreshCw className="mr-2 h-4 w-4" /> Tentar de novo
        </Button>
      </Card>
    )
  return null
}

type Tone = 'neutral' | 'good' | 'warn' | 'bad'

function Kpi({ label, value, hint, tone = 'neutral' }: { label: string; value: string; hint?: string; tone?: Tone }) {
  const tones: Record<Tone, string> = {
    neutral: 'text-[#341539]',
    good: 'text-emerald-700',
    warn: 'text-amber-700',
    bad: 'text-rose-700',
  }
  return (
    <Card className="p-5">
      <p className="text-xs font-semibold uppercase tracking-wide text-[#8a7290]">{label}</p>
      <p className={`mt-2 text-2xl font-black tabular-nums ${tones[tone]}`}>{value}</p>
      {hint && <p className="mt-1 text-xs text-[#6d5872]">{hint}</p>}
    </Card>
  )
}

function Bar({ value, max, color }: { value: number; max: number; color: string }) {
  const width = max > 0 ? Math.min(100, Math.round((Math.abs(value) / max) * 100)) : 0
  return (
    <div className="h-2 w-full rounded-full bg-[#f3ecf4]">
      <div className="h-2 rounded-full" style={{ width: `${width}%`, background: color }} />
    </div>
  )
}

function Alerts({ alerts }: { alerts: MonthOverview['alerts'] }) {
  if (!alerts.length) return null
  return (
    <div className="space-y-2" role="list" aria-label="Alertas">
      {alerts.map(alert => {
        const Icon = alert.level === 'critical' ? ShieldAlert : alert.level === 'warning' ? AlertTriangle : Info
        const tone = alert.level === 'critical' ? 'border-rose-200 bg-rose-50 text-rose-800' : alert.level === 'warning' ? 'border-amber-200 bg-amber-50 text-amber-800' : 'border-sky-100 bg-sky-50 text-sky-800'
        return (
          <div key={alert.code} role="listitem" className={`flex items-start gap-3 rounded-2xl border px-4 py-3 text-sm ${tone}`}>
            <Icon className="mt-0.5 h-4 w-4 shrink-0" />
            <span>{alert.message}</span>
          </div>
        )
      })}
    </div>
  )
}

function useAreas() {
  return useLoad(() => planningApi.areas().then(result => result.areas), [])
}

// ---------------- painel do mês ----------------

export function PlanningDashboardScreen() {
  const [month, setMonth] = useState(currentMonth())
  const [areaId, setAreaId] = useState('')
  const areas = useAreas()
  const overview = useLoad(() => planningApi.month(month, areaId || undefined), [month, areaId])
  const data = overview.data

  const maxCategory = useMemo(() => Math.max(1, ...(data?.byCategory ?? []).map(row => Math.max(cents(row.planned), cents(row.realized)))), [data])
  const bankTotal = (data?.bank.accounts ?? []).filter(row => row.currency === 'BRL').reduce((sum, row) => sum + cents(row.balance), 0)

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <MonthPicker month={month} onChange={setMonth} />
        <AreaPicker areas={areas.data ?? []} value={areaId} onChange={setAreaId} />
      </div>
      <State loading={overview.loading} error={overview.error} onRetry={overview.reload} />
      {data && (
        <>
          <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
            <Kpi label="Saldo nos bancos" value={brl(bankTotal)} hint="O que está nas contas agora" />
            <Kpi
              label="Disponível gerencial"
              value={brl(data.totals.managerialAvailable)}
              hint="Recebido menos o que já está destinado"
              tone={cents(data.totals.managerialAvailable) < 0 ? 'bad' : 'neutral'}
            />
            <Kpi
              label="Resultado com o recebido"
              value={brl(data.totals.resultConfirmed)}
              hint="Só dinheiro que já entrou"
              tone={cents(data.totals.resultConfirmed) < 0 ? 'bad' : 'good'}
            />
            <Kpi
              label="Resultado previsto"
              value={brl(data.totals.resultProjected)}
              hint={data.totals.surplusDependsOnUnconfirmedIncome ? 'Positivo só se as receitas previstas entrarem' : 'Inclui receitas previstas'}
              tone={cents(data.totals.resultProjected) < 0 ? 'bad' : data.totals.surplusDependsOnUnconfirmedIncome ? 'warn' : 'neutral'}
            />
          </div>
          <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
            <Kpi label="Receitas recebidas" value={brl(data.totals.incomeReceived)} />
            <Kpi label="Receitas previstas" value={brl(data.totals.incomeExpected)} hint={`${brl(data.totals.incomeNotMoneyYet)} em propostas/metas, fora da conta`} />
            <Kpi label="Despesas planejadas" value={brl(data.totals.expensesPlanned)} />
            <Kpi label="Despesas realizadas" value={brl(data.totals.expensesRealized)} />
          </div>
          {cents(data.totals.reservedForFutureMonths) > 0 && (
            <p className="text-sm text-[#6d5872]">
              {brl(data.totals.reservedForFutureMonths)} deste mês já estão reservados para despesas de meses seguintes.
            </p>
          )}
          <Alerts alerts={data.alerts} />
          <div className="grid gap-6 xl:grid-cols-2">
            <Card>
              <h2 className="text-lg font-bold text-[#341539]">Planejado x realizado por categoria</h2>
              <div className="mt-4 space-y-3">
                {data.byCategory.slice(0, 12).map(row => (
                  <div key={row.category?.id ?? 'none'}>
                    <div className="flex justify-between text-sm">
                      <span className="text-[#341539]">{row.category?.path ?? 'Sem categoria'}</span>
                      <span className="tabular-nums text-[#6d5872]">
                        {brl(row.realized)} / {brl(row.planned)}
                      </span>
                    </div>
                    <div className="mt-1 space-y-1">
                      <Bar value={cents(row.planned)} max={maxCategory} color="#c9b6cd" />
                      <Bar value={cents(row.realized)} max={maxCategory} color={cents(row.realized) > cents(row.planned) && cents(row.planned) > 0 ? '#e11d48' : '#341539'} />
                    </div>
                  </div>
                ))}
                {!data.byCategory.length && <p className="text-sm text-[#6d5872]">Nada planejado nem gasto neste mês.</p>}
              </div>
              <p className="mt-3 text-xs text-[#8a7290]">Barra clara: planejado. Barra escura: realizado (vermelha quando passa do planejado).</p>
            </Card>
            <div className="space-y-6">
              <Card>
                <h2 className="text-lg font-bold text-[#341539]">Vence nos próximos 10 dias</h2>
                <ul className="mt-3 divide-y divide-[#f3ecf4]">
                  {data.upcoming.map(item => (
                    <li key={item.id} className="flex justify-between py-2 text-sm">
                      <span>{item.name}</span>
                      <span className="tabular-nums">
                        {item.dueDate.slice(8, 10)}/{item.dueDate.slice(5, 7)} · {brl(item.remaining)}
                      </span>
                    </li>
                  ))}
                  {!data.upcoming.length && <li className="py-2 text-sm text-[#6d5872]">Nada a vencer.</li>}
                </ul>
              </Card>
              <Card>
                <h2 className="text-lg font-bold text-[#341539]">Sem cobertura</h2>
                <ul className="mt-3 divide-y divide-[#f3ecf4]">
                  {data.unfunded.map(item => (
                    <li key={item.id} className="flex justify-between py-2 text-sm">
                      <span>{item.name}</span>
                      <span className="tabular-nums text-rose-700">{brl(item.unfunded)}</span>
                    </li>
                  ))}
                  {!data.unfunded.length && (
                    <li className="flex items-center gap-2 py-2 text-sm text-emerald-700">
                      <CheckCircle2 className="h-4 w-4" /> Todas as despesas têm receita destinada.
                    </li>
                  )}
                </ul>
              </Card>
              {data.goals.length > 0 && (
                <Card>
                  <h2 className="text-lg font-bold text-[#341539]">Metas</h2>
                  <div className="mt-3 space-y-3">
                    {data.goals.map(goal => (
                      <div key={goal.id}>
                        <div className="flex justify-between text-sm">
                          <span>{goal.name}</span>
                          <span className="tabular-nums">{goal.progressPercent ?? 0}%</span>
                        </div>
                        <Bar value={goal.progressPercent ?? 0} max={100} color="#7c3aed" />
                      </div>
                    ))}
                  </div>
                </Card>
              )}
            </div>
          </div>
        </>
      )}
    </div>
  )
}

// ---------------- planejamento do mês por fonte ----------------

export function PlanningMonthScreen() {
  const [month, setMonth] = useState(currentMonth())
  const [areaId, setAreaId] = useState('')
  const areas = useAreas()
  const coverage = useLoad<Coverage>(() => planningApi.coverage(month, areaId || undefined), [month, areaId])
  const funds = useLoad<FundsByIncome>(() => planningApi.funds(month, areaId || undefined), [month, areaId])

  const bySource = useMemo(() => {
    const groups = new Map<string, { name: string; lines: Array<{ expense: string; amount: string | null; confirmed: string | null }> }>()
    for (const line of coverage.data?.expenses ?? []) {
      for (const source of line.sources) {
        const group = groups.get(source.expectedIncomeId) ?? { name: `${source.income} (${source.incomeMonth})`, lines: [] }
        group.lines.push({ expense: line.name, amount: source.amount, confirmed: source.confirmed })
        groups.set(source.expectedIncomeId, group)
      }
    }
    return [...groups.entries()]
  }, [coverage.data])

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <MonthPicker month={month} onChange={setMonth} />
        <AreaPicker areas={areas.data ?? []} value={areaId} onChange={setAreaId} />
      </div>
      <State loading={coverage.loading} error={coverage.error} onRetry={coverage.reload} />
      {funds.data && (
        <Card className="overflow-x-auto">
          <h2 className="text-lg font-bold text-[#341539]">Receitas do mês</h2>
          <table className="mt-3 w-full min-w-[640px] text-sm">
            <thead className="text-left text-xs uppercase text-[#8a7290]">
              <tr>
                <th className="py-2">Receita</th>
                <th>Status</th>
                <th className="text-right">Previsto</th>
                <th className="text-right">Recebido</th>
                <th className="text-right">Destinado</th>
                <th className="text-right">Livre</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#f3ecf4]">
              {funds.data.incomes.map(income => (
                <tr key={income.id} className={income.countsAsMoney ? '' : 'text-[#8a7290]'}>
                  <td className="py-2">{income.name}</td>
                  <td>{income.countsAsMoney ? income.status : `${income.status} (não é dinheiro)`}</td>
                  <td className="text-right tabular-nums">{brl(income.expected)}</td>
                  <td className="text-right tabular-nums">{brl(income.received)}</td>
                  <td className="text-right tabular-nums">{brl(income.committed)}</td>
                  <td className="text-right tabular-nums">{brl(income.available)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </Card>
      )}
      {coverage.data && (
        <>
          <Card className="overflow-x-auto">
            <h2 className="text-lg font-bold text-[#341539]">Despesas e cobertura</h2>
            <table className="mt-3 w-full min-w-[760px] text-sm">
              <thead className="text-left text-xs uppercase text-[#8a7290]">
                <tr>
                  <th className="py-2">Despesa</th>
                  <th>Vence</th>
                  <th>Status</th>
                  <th className="text-right">Planejado</th>
                  <th className="text-right">Pago</th>
                  <th className="text-right">Coberto (previsto)</th>
                  <th className="text-right">Coberto (recebido)</th>
                  <th className="text-right">Falta</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#f3ecf4]">
                {coverage.data.expenses.map(line => (
                  <tr key={line.budgetItemId}>
                    <td className="py-2">{line.name}</td>
                    <td>{line.dueDate ? `${line.dueDate.slice(8, 10)}/${line.dueDate.slice(5, 7)}` : '—'}</td>
                    <td>{line.status}</td>
                    <td className="text-right tabular-nums">{brl(line.planned)}</td>
                    <td className="text-right tabular-nums">{brl(line.realized)}</td>
                    <td className="text-right tabular-nums">{brl(line.coveredByExpected)}</td>
                    <td className="text-right tabular-nums">{brl(line.coveredByReceived)}</td>
                    <td className={`text-right tabular-nums ${cents(line.uncoveredByExpected) > 0 ? 'text-rose-700' : ''}`}>{brl(line.uncoveredByExpected)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </Card>
          <Card>
            <h2 className="text-lg font-bold text-[#341539]">Qual receita paga o quê</h2>
            <div className="mt-3 grid gap-4 md:grid-cols-2">
              {bySource.map(([id, group]) => (
                <div key={id} className="rounded-2xl border border-[#eadfec] p-4">
                  <p className="font-semibold text-[#341539]">{group.name}</p>
                  <ul className="mt-2 space-y-1 text-sm">
                    {group.lines.map((line, index) => (
                      <li key={index} className="flex justify-between">
                        <span>{line.expense}</span>
                        <span className="tabular-nums">
                          {brl(line.amount)} <span className="text-xs text-[#8a7290]">({brl(line.confirmed)} já recebido)</span>
                        </span>
                      </li>
                    ))}
                  </ul>
                </div>
              ))}
              {!bySource.length && <p className="text-sm text-[#6d5872]">Nenhuma receita destinada a despesas neste mês.</p>}
            </div>
          </Card>
        </>
      )}
    </div>
  )
}

// ---------------- empresa / projeto ----------------

export function BusinessScreen() {
  const [month, setMonth] = useState(currentMonth())
  const areas = useAreas()
  const businessAreas = (areas.data ?? []).filter(area => area.kind !== 'personal')
  const [areaId, setAreaId] = useState('')
  const selected = areaId || businessAreas[0]?.id || ''
  const business = useLoad<BusinessOverview | null>(() => (selected ? planningApi.business(selected, month) : Promise.resolve(null)), [selected, month])
  const data = business.data
  const maxHistory = Math.max(1, ...(data?.history ?? []).map(row => Math.max(cents(row.revenue), cents(row.costs))))

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <MonthPicker month={month} onChange={setMonth} />
        <AreaPicker areas={areas.data ?? []} value={selected} onChange={setAreaId} onlyBusiness />
      </div>
      <State loading={business.loading} error={business.error} onRetry={business.reload} />
      {data && (
        <>
          <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
            <Kpi label="Faturamento recebido" value={brl(data.revenueReceived)} hint={`${brl(data.revenueExpected)} previsto`} />
            <Kpi label="Custos" value={brl(data.operationalCosts)} hint={`${brl(data.plannedCosts)} planejado`} />
            <Kpi label="Lucro líquido" value={brl(data.netProfit)} tone={cents(data.netProfit) < 0 ? 'bad' : 'good'} />
            <Kpi
              label="Para empatar"
              value={data.newClientsToBreakEven > 0 ? `${data.newClientsToBreakEven} cliente(s)` : 'Empatado'}
              hint={`Faltam ${brl(data.revenueGapToBreakEven)} · ticket médio ${brl(data.averageTicket)}`}
              tone={data.newClientsToBreakEven > 0 ? 'warn' : 'good'}
            />
          </div>
          <Alerts alerts={data.alerts} />
          <div className="grid gap-6 xl:grid-cols-2">
            <Card>
              <h2 className="text-lg font-bold text-[#341539]">Evolução</h2>
              <div className="mt-4 space-y-3">
                {data.history.map(row => (
                  <div key={row.month}>
                    <div className="flex justify-between text-sm">
                      <span className="capitalize">{monthLabel(row.month)}</span>
                      <span className={`tabular-nums ${cents(row.netProfit) < 0 ? 'text-rose-700' : 'text-emerald-700'}`}>{brl(row.netProfit)}</span>
                    </div>
                    <Bar value={cents(row.revenue)} max={maxHistory} color="#059669" />
                    <div className="mt-1" />
                    <Bar value={cents(row.costs)} max={maxHistory} color="#e11d48" />
                  </div>
                ))}
              </div>
              <p className="mt-3 text-xs text-[#8a7290]">Verde: faturamento. Vermelho: custos.</p>
            </Card>
            <Card>
              <h2 className="text-lg font-bold text-[#341539]">Parcelas futuras</h2>
              <p className="text-sm text-[#6d5872]">Investimento contratado: {brl(data.contractedInvestment)}</p>
              <ul className="mt-3 divide-y divide-[#f3ecf4]">
                {data.futureInstallments
                  .filter(row => cents(row.total) > 0)
                  .map(row => (
                    <li key={row.month} className="flex justify-between py-2 text-sm">
                      <span className="capitalize">{monthLabel(row.month)}</span>
                      <span className="tabular-nums">{brl(row.total)}</span>
                    </li>
                  ))}
              </ul>
            </Card>
          </div>
        </>
      )}
      {!selected && !areas.loading && <p className="text-sm text-[#6d5872]">Cadastre uma empresa ou projeto para ver esta visão.</p>}
    </div>
  )
}

// ---------------- central de revisão ----------------

export function ReviewCenterScreen() {
  const [month, setMonth] = useState(currentMonth())
  const review = useLoad(() => planningApi.review(month), [month])
  const [busy, setBusy] = useState<string | null>(null)
  const [message, setMessage] = useState<string | null>(null)

  async function act(item: ReviewItem, action: 'accept' | 'dismiss') {
    setBusy(item.id)
    setMessage(null)
    try {
      await planningApi.resolveReview(item.id, { action })
      review.reload()
    } catch (error) {
      setMessage(error instanceof Error ? error.message : String(error))
    } finally {
      setBusy(null)
    }
  }

  const counts = review.data?.counts ?? {}
  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <MonthPicker month={month} onChange={setMonth} />
        <div className="flex flex-wrap gap-2">
          {Object.entries(counts).map(([kind, count]) => (
            <span key={kind} className="rounded-full border border-[#eadfec] bg-white px-3 py-1 text-xs text-[#341539]">
              {REVIEW_LABELS[kind] ?? kind}: {count}
            </span>
          ))}
        </div>
      </div>
      <State loading={review.loading} error={review.error} onRetry={review.reload} />
      {message && <p className="text-sm text-rose-700">{message}</p>}
      {review.data && (
        <Card className="overflow-x-auto p-0">
          <table className="w-full min-w-[720px] text-sm">
            <thead className="text-left text-xs uppercase text-[#8a7290]">
              <tr>
                <th className="px-5 py-3">O quê</th>
                <th>Transação</th>
                <th className="text-right">Valor</th>
                <th>Detalhe</th>
                <th className="px-5 text-right">Ação</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#f3ecf4]">
              {review.data.items.map(item => {
                const suggestion = item.details.suggestion as { category?: { path?: string | null } | null } | undefined
                return (
                  <tr key={item.id}>
                    <td className="px-5 py-3 font-medium">{REVIEW_LABELS[item.kind] ?? item.kind}</td>
                    <td>
                      {item.transaction ? (
                        <>
                          <div>{item.transaction.merchant ?? item.transaction.description}</div>
                          <div className="text-xs text-[#8a7290]">
                            {item.transaction.date} · {item.transaction.account}
                          </div>
                        </>
                      ) : (
                        '—'
                      )}
                    </td>
                    <td className="text-right tabular-nums">{item.transaction ? brl(item.transaction.amount) : '—'}</td>
                    <td className="text-xs text-[#6d5872]">
                      {suggestion?.category?.path ? `Sugere: ${suggestion.category.path}${item.confidence ? ` (${item.confidence}%)` : ''}` : String(item.details.reason ?? '')}
                    </td>
                    <td className="space-x-2 px-5 text-right">
                      {item.kind === 'suggestion' && (
                        <Button size="sm" disabled={busy === item.id} onClick={() => act(item, 'accept')}>
                          Aceitar
                        </Button>
                      )}
                      <Button size="sm" variant="secondary" disabled={busy === item.id} onClick={() => act(item, 'dismiss')}>
                        Dispensar
                      </Button>
                    </td>
                  </tr>
                )
              })}
              {!review.data.items.length && (
                <tr>
                  <td colSpan={5} className="px-5 py-6 text-center text-sm text-emerald-700">
                    Nada pendente neste mês.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </Card>
      )}
    </div>
  )
}
