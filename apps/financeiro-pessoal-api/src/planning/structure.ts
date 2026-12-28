import type { FinanceDb } from '../finance/db.js'
import {
  type Actor,
  PlanningError,
  audit,
  checkVersion,
  has,
  inTransaction,
  invalid,
  newId,
  nowIso,
  oneOf,
  optionalInt,
  requiredText,
  text,
} from './common.js'

export const AREA_KINDS = ['personal', 'company', 'project', 'cost_center'] as const
export const CATEGORY_KINDS = ['expense', 'income', 'both'] as const
const STATUSES = ['active', 'archived'] as const

export interface AreaRow {
  id: string
  name: string
  parent_id: string | null
  kind: (typeof AREA_KINDS)[number]
  color: string | null
  icon: string | null
  description: string | null
  sort_order: number
  status: 'active' | 'archived'
  version: number
  created_at: string
  updated_at: string
}

export interface CategoryRow {
  id: string
  name: string
  kind: (typeof CATEGORY_KINDS)[number]
  parent_id: string | null
  scope: string
  area_id: string | null
  color: string | null
  icon: string | null
  description: string | null
  status: 'active' | 'archived'
  version: number
  created_at: string
  updated_at: string | null
}

/**
 * Areas (personal, companies, projects, cost centers) and categories.
 * Both are trees the user edits; nothing here is a fixed list in code.
 */
export class StructureService {
  constructor(private readonly db: FinanceDb) {}

  // ---------------- areas ----------------

  listAreas(includeArchived = false) {
    const rows = this.db
      .prepare(`SELECT * FROM financial_areas ${includeArchived ? '' : "WHERE status = 'active'"} ORDER BY sort_order, name`)
      .all() as AreaRow[]
    const byId = new Map(rows.map(row => [row.id, row]))
    return rows.map(row => this.presentArea(row, byId))
  }

  getArea(id: string) {
    return this.db.prepare('SELECT * FROM financial_areas WHERE id = ?').get(id) as AreaRow | undefined
  }

  requireArea(id: string, { active = true } = {}) {
    const row = this.getArea(id)
    if (!row) throw new PlanningError(404, 'area_not_found', `Área ou centro de custo ${id} não existe.`)
    if (active && row.status !== 'active') throw new PlanningError(409, 'area_archived', `${row.name} está arquivada.`)
    return row
  }

  /** Lineage from the root, e.g. Prosperfy > ProsperScreen. */
  areaPath(id: string | null): string | null {
    if (!id) return null
    const names: string[] = []
    let current = this.getArea(id)
    let guard = 0
    while (current && guard < 20) {
      names.unshift(current.name)
      current = current.parent_id ? this.getArea(current.parent_id) : undefined
      guard += 1
    }
    return names.join(' > ')
  }

  /** Root area (company or personal) an area belongs to. */
  rootArea(id: string | null): AreaRow | undefined {
    if (!id) return undefined
    let current = this.getArea(id)
    let guard = 0
    while (current?.parent_id && guard < 20) {
      current = this.getArea(current.parent_id)
      guard += 1
    }
    return current
  }

  /** The area and everything below it. Used by "consolidated by company". */
  areaSubtree(id: string): string[] {
    const rows = this.db.prepare('SELECT id, parent_id FROM financial_areas').all() as Array<{ id: string; parent_id: string | null }>
    const out = [id]
    for (let i = 0; i < out.length; i += 1) {
      for (const row of rows) if (row.parent_id === out[i] && !out.includes(row.id)) out.push(row.id)
    }
    return out
  }

  createArea(body: Record<string, unknown>, actor: Actor) {
    const name = requiredText(body.name, 'name', 80)
    const parentId = text(body.parentId, 'parentId')
    if (parentId) this.requireArea(parentId)
    const kind = oneOf(body.kind, AREA_KINDS, 'kind', parentId ? 'project' : 'company')
    const now = nowIso()
    const id = newId('area')
    return inTransaction(this.db, () => {
      this.assertUniqueArea(name, parentId, null)
      this.db
        .prepare(
          `INSERT INTO financial_areas (id, name, parent_id, kind, color, icon, description, sort_order, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          name,
          parentId,
          kind,
          text(body.color, 'color', 20),
          text(body.icon, 'icon', 40),
          text(body.description, 'description', 500),
          optionalInt(body.sortOrder, 'sortOrder', 0, 100000) ?? 100,
          now,
          now,
        )
      const created = this.getArea(id)!
      audit(this.db, actor, 'area', id, 'create', null, created)
      return this.presentArea(created)
    })
  }

  updateArea(id: string, body: Record<string, unknown>, actor: Actor) {
    return inTransaction(this.db, () => {
      const before = this.requireArea(id, { active: false })
      checkVersion(before, body.expectedVersion, 'A área')
      const name = has(body, 'name') ? requiredText(body.name, 'name', 80) : before.name
      const parentId = has(body, 'parentId') ? text(body.parentId, 'parentId') : before.parent_id
      if (parentId) {
        this.requireArea(parentId)
        if (this.areaSubtree(id).includes(parentId)) throw invalid('parentId', 'não pode ser a própria área nem uma área abaixo dela.')
      }
      if (name !== before.name || parentId !== before.parent_id) this.assertUniqueArea(name, parentId, id)
      const next = {
        name,
        parent_id: parentId,
        kind: has(body, 'kind') ? oneOf(body.kind, AREA_KINDS, 'kind') : before.kind,
        color: has(body, 'color') ? text(body.color, 'color', 20) : before.color,
        icon: has(body, 'icon') ? text(body.icon, 'icon', 40) : before.icon,
        description: has(body, 'description') ? text(body.description, 'description', 500) : before.description,
        sort_order: has(body, 'sortOrder') ? optionalInt(body.sortOrder, 'sortOrder', 0, 100000) ?? 100 : before.sort_order,
        status: has(body, 'status') ? oneOf(body.status, STATUSES, 'status') : before.status,
      }
      this.db
        .prepare(
          `UPDATE financial_areas SET name = @name, parent_id = @parent_id, kind = @kind, color = @color, icon = @icon,
             description = @description, sort_order = @sort_order, status = @status,
             version = version + 1, updated_at = @now
           WHERE id = @id`,
        )
        .run({ ...next, id, now: nowIso() })
      const after = this.getArea(id)!
      audit(this.db, actor, 'area', id, next.status !== before.status ? next.status === 'archived' ? 'archive' : 'restore' : 'update', before, after)
      return this.presentArea(after)
    })
  }

  archiveArea(id: string, body: Record<string, unknown>, actor: Actor) {
    return this.updateArea(id, { ...body, status: 'archived' }, actor)
  }

  // ---------------- categories ----------------

  listCategories(filters: { areaId?: string; kind?: string; includeArchived?: boolean; flat?: boolean } = {}) {
    const rows = this.db
      .prepare(`SELECT * FROM financial_categories ${filters.includeArchived ? '' : "WHERE status = 'active'"} ORDER BY name`)
      .all() as CategoryRow[]
    const byId = new Map(rows.map(row => [row.id, row]))
    let list = rows
    if (filters.areaId) {
      const areas = new Set(this.areaSubtree(filters.areaId))
      list = list.filter(row => row.area_id && areas.has(row.area_id))
    }
    if (filters.kind) list = list.filter(row => row.kind === filters.kind || row.kind === 'both')
    const presented = list.map(row => this.presentCategory(row, byId))
    presented.sort((a, b) => a.path.localeCompare(b.path, 'pt-BR'))
    if (filters.flat !== false) return { categories: presented }
    return { categories: presented }
  }

  getCategory(id: string) {
    return this.db.prepare('SELECT * FROM financial_categories WHERE id = ?').get(id) as CategoryRow | undefined
  }

  requireCategory(id: string, { active = true } = {}) {
    const row = this.getCategory(id)
    if (!row) throw new PlanningError(404, 'category_not_found', `Categoria ${id} não existe.`)
    if (active && row.status !== 'active') throw new PlanningError(409, 'category_archived', `${row.name} está arquivada.`)
    return row
  }

  categoryPath(id: string | null): string | null {
    if (!id) return null
    const names: string[] = []
    let current = this.getCategory(id)
    let guard = 0
    while (current && guard < 20) {
      names.unshift(current.name)
      current = current.parent_id ? this.getCategory(current.parent_id) : undefined
      guard += 1
    }
    return names.join(' > ')
  }

  createCategory(body: Record<string, unknown>, actor: Actor) {
    const name = requiredText(body.name, 'name', 80)
    const parentId = text(body.parentId, 'parentId')
    const parent = parentId ? this.requireCategory(parentId) : undefined
    const areaId = text(body.areaId, 'areaId') ?? parent?.area_id ?? null
    if (areaId) this.requireArea(areaId)
    const kind = oneOf(body.kind, CATEGORY_KINDS, 'kind', parent?.kind ?? 'expense')
    const id = newId('cat')
    const now = nowIso()
    return inTransaction(this.db, () => {
      this.assertUniqueCategory(name, parentId, null)
      this.db
        .prepare(
          `INSERT INTO financial_categories (id, name, kind, parent_id, scope, area_id, color, icon, description, status, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?)`,
        )
        .run(
          id,
          name,
          kind,
          parentId,
          this.scopeForArea(areaId),
          areaId,
          text(body.color, 'color', 20) ?? parent?.color ?? null,
          text(body.icon, 'icon', 40) ?? parent?.icon ?? null,
          text(body.description, 'description', 500),
          now,
          now,
        )
      const created = this.getCategory(id)!
      audit(this.db, actor, 'category', id, 'create', null, created)
      return this.presentCategory(created)
    })
  }

  /**
   * Creates a whole path at once ("Pessoal > Moradia > Aluguel" style),
   * reusing every level that already exists. Used by imports and agents.
   */
  ensureCategoryPath(path: string[], defaults: { areaId?: string | null; kind?: string }, actor: Actor) {
    let parentId: string | null = null
    let last: CategoryRow | undefined
    for (const part of path) {
      const name = part.trim()
      if (!name) continue
      const existing = this.db
        .prepare(`SELECT * FROM financial_categories WHERE coalesce(parent_id, '') = ? AND lower(name) = lower(?) AND status = 'active'`)
        .get(parentId ?? '', name) as CategoryRow | undefined
      if (existing) {
        last = existing
      } else {
        const created = this.createCategory({ name, parentId, areaId: defaults.areaId ?? last?.area_id ?? null, kind: defaults.kind }, actor)
        last = this.getCategory(created.id)
      }
      parentId = last!.id
    }
    if (!last) throw invalid('categoryPath', 'está vazio.')
    return last
  }

  updateCategory(id: string, body: Record<string, unknown>, actor: Actor) {
    return inTransaction(this.db, () => {
      const before = this.requireCategory(id, { active: false })
      checkVersion(before, body.expectedVersion, 'A categoria')
      const name = has(body, 'name') ? requiredText(body.name, 'name', 80) : before.name
      const parentId = has(body, 'parentId') ? text(body.parentId, 'parentId') : before.parent_id
      if (parentId) {
        this.requireCategory(parentId)
        if (this.categorySubtree(id).includes(parentId)) throw invalid('parentId', 'não pode ser a própria categoria nem uma abaixo dela.')
      }
      if (name !== before.name || parentId !== before.parent_id) this.assertUniqueCategory(name, parentId, id)
      const areaId = has(body, 'areaId') ? text(body.areaId, 'areaId') : before.area_id
      if (areaId && areaId !== before.area_id) this.requireArea(areaId)
      const status = has(body, 'status') ? oneOf(body.status, STATUSES, 'status') : before.status
      const next = {
        name,
        parent_id: parentId,
        kind: has(body, 'kind') ? oneOf(body.kind, CATEGORY_KINDS, 'kind') : before.kind,
        area_id: areaId,
        scope: this.scopeForArea(areaId),
        color: has(body, 'color') ? text(body.color, 'color', 20) : before.color,
        icon: has(body, 'icon') ? text(body.icon, 'icon', 40) : before.icon,
        description: has(body, 'description') ? text(body.description, 'description', 500) : before.description,
        status,
      }
      this.db
        .prepare(
          `UPDATE financial_categories SET name = @name, parent_id = @parent_id, kind = @kind, area_id = @area_id, scope = @scope,
             color = @color, icon = @icon, description = @description, status = @status,
             version = version + 1, updated_at = @now
           WHERE id = @id`,
        )
        .run({ ...next, id, now: nowIso() })
      const after = this.getCategory(id)!
      audit(this.db, actor, 'category', id, status !== before.status ? status === 'archived' ? 'archive' : 'restore' : 'update', before, after)
      return this.presentCategory(after)
    })
  }

  /**
   * Archiving keeps every past classification readable. Children are
   * archived too, unless the caller moves them first.
   */
  archiveCategory(id: string, body: Record<string, unknown>, actor: Actor) {
    return inTransaction(this.db, () => {
      const result = this.updateCategory(id, { ...body, status: 'archived' }, actor)
      for (const child of this.categorySubtree(id).slice(1)) {
        const row = this.getCategory(child)
        if (row?.status === 'active') this.updateCategory(child, { status: 'archived' }, actor)
      }
      return result
    })
  }

  categorySubtree(id: string): string[] {
    const rows = this.db.prepare('SELECT id, parent_id FROM financial_categories').all() as Array<{ id: string; parent_id: string | null }>
    const out = [id]
    for (let i = 0; i < out.length; i += 1) {
      for (const row of rows) if (row.parent_id === out[i] && !out.includes(row.id)) out.push(row.id)
    }
    return out
  }

  /** Legacy personal/business flag kept in step with the area, for old readers. */
  private scopeForArea(areaId: string | null) {
    if (!areaId) return 'personal'
    return this.rootArea(areaId)?.kind === 'personal' ? 'personal' : 'business'
  }

  private assertUniqueArea(name: string, parentId: string | null, exceptId: string | null) {
    const clash = this.db
      .prepare(`SELECT id FROM financial_areas WHERE coalesce(parent_id, '') = ? AND lower(name) = lower(?) AND status = 'active' AND id <> ?`)
      .get(parentId ?? '', name, exceptId ?? '') as { id: string } | undefined
    if (clash) throw new PlanningError(409, 'duplicate_area', `Já existe "${name}" neste nível.`, { existingId: clash.id })
  }

  private assertUniqueCategory(name: string, parentId: string | null, exceptId: string | null) {
    const clash = this.db
      .prepare(`SELECT id FROM financial_categories WHERE coalesce(parent_id, '') = ? AND lower(name) = lower(?) AND status = 'active' AND id <> ?`)
      .get(parentId ?? '', name, exceptId ?? '') as { id: string } | undefined
    if (clash) throw new PlanningError(409, 'duplicate_category', `Já existe a categoria "${name}" neste nível.`, { existingId: clash.id })
  }

  presentArea(row: AreaRow, byId?: Map<string, AreaRow>) {
    void byId
    return {
      id: row.id,
      name: row.name,
      path: this.areaPath(row.id),
      parentId: row.parent_id,
      kind: row.kind,
      color: row.color,
      icon: row.icon,
      description: row.description,
      sortOrder: row.sort_order,
      status: row.status,
      version: row.version,
      updatedAt: row.updated_at,
    }
  }

  presentCategory(row: CategoryRow, byId?: Map<string, CategoryRow>) {
    void byId
    return {
      id: row.id,
      name: row.name,
      path: this.categoryPath(row.id) ?? row.name,
      parentId: row.parent_id,
      kind: row.kind,
      areaId: row.area_id,
      area: this.areaPath(row.area_id),
      color: row.color,
      icon: row.icon,
      description: row.description,
      status: row.status,
      version: row.version,
      updatedAt: row.updated_at ?? row.created_at,
    }
  }

  categoryRef(id: string | null) {
    if (!id) return null
    const row = this.getCategory(id)
    return row ? { id: row.id, name: row.name, path: this.categoryPath(row.id) } : { id, name: null, path: null }
  }

  areaRef(id: string | null) {
    if (!id) return null
    const row = this.getArea(id)
    return row ? { id: row.id, name: row.name, path: this.areaPath(row.id), kind: row.kind } : { id, name: null, path: null, kind: null }
  }
}
