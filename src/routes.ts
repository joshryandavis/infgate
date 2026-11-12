import type { DatabaseSync } from 'node:sqlite'
import type { Catalog, CatalogEntry } from './catalog.ts'
import type { Provider } from './providers/types.ts'

/** A custom model id published by infgate and forwarded to one provider model. */
export interface Route {
  id: string
  provider: string
  model: string
  createdAt: number
}

/** Whether a route's target can be served right now, and why not when it cannot. */
export interface RouteStatus {
  served: boolean
  reason?: string
  target?: CatalogEntry
}

/** Flat, URL-safe, and never mistakable for `<provider>/<model>`. */
const ROUTE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/

export function validRouteId(id: string): boolean {
  return id.length <= 100 && ROUTE_ID.test(id)
}

/** Routes persisted in SQLite and applied live from memory. */
export class Routes {
  readonly #db: DatabaseSync
  readonly #byId = new Map<string, Route>()

  constructor(db: DatabaseSync) {
    this.#db = db
    const rows = db.prepare('SELECT id, provider, model_id, created_at FROM routes ORDER BY id').all() as Array<{
      id: string
      provider: string
      model_id: string
      created_at: number
    }>
    for (const row of rows) {
      this.#byId.set(row.id, { id: row.id, provider: row.provider, model: row.model_id, createdAt: row.created_at })
    }
  }

  list(): Route[] {
    return [...this.#byId.values()].sort((a, b) => a.id.localeCompare(b.id))
  }

  get(id: string): Route | undefined {
    return this.#byId.get(id)
  }

  /** Create a route or retarget it; the id is the key. */
  set(id: string, provider: string, model: string): Route {
    const createdAt = this.#byId.get(id)?.createdAt ?? Date.now()
    this.#db
      .prepare(`INSERT INTO routes (id, provider, model_id, created_at) VALUES (?, ?, ?, ?)
        ON CONFLICT (id) DO UPDATE SET provider = excluded.provider, model_id = excluded.model_id`)
      .run(id, provider, model, createdAt)
    const route = { id, provider, model, createdAt }
    this.#byId.set(id, route)
    return route
  }

  delete(id: string): boolean {
    const { changes } = this.#db.prepare('DELETE FROM routes WHERE id = ?').run(id)
    if (Number(changes) === 0) return false
    this.#byId.delete(id)
    return true
  }
}

/**
 * A target follows the same rules as the catalogue: its provider must exist and be on,
 * its model must be on and support chat. A target the provider has not listed yet is still forwarded.
 */
export function routeStatus(route: Route, providers: Map<string, Provider>, catalog: Catalog): RouteStatus {
  if (!providers.has(route.provider)) return { served: false, reason: `unknown provider "${route.provider}"` }
  if (catalog.isProviderDisabled(route.provider)) return { served: false, reason: `provider "${route.provider}" is disabled` }
  const target = catalog.get(route.provider, route.model)
  if (target && !target.supported) {
    return { served: false, target, reason: `target "${route.provider}/${route.model}" uses unsupported protocol "${target.protocol}"` }
  }
  if (catalog.isDisabled(route.provider, route.model)) {
    return { served: false, ...(target ? { target } : {}), reason: `target "${route.provider}/${route.model}" is disabled` }
  }
  return { served: true, ...(target ? { target } : {}) }
}
