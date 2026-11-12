import type { DatabaseSync } from 'node:sqlite'
import { enrich, fetchModelsDev, type ModelsDevIndex } from './models-dev.ts'
import { modelsDevKey } from './providers/generic.ts'
import type { CatalogModel, Provider, ProviderConfig } from './providers/types.ts'

export interface CatalogEntry extends CatalogModel {
  provider: string
  firstSeen: number
  lastSeen: number
}

/** A catalogue entry as listed: `disabled` is the user's toggle, not a provider fact. */
export interface CatalogListing extends CatalogEntry {
  disabled: boolean
  /** The whole provider is off; the model is not served whatever its own toggle says. */
  providerDisabled: boolean
}

export interface RefreshResult {
  provider: string
  added: number
  removed: number
  changed: number
  error?: string
}

const MODELS_DEV_TTL_MS = 24 * 3_600_000
const NOT_FOUND_DEBOUNCE_MS = 60_000

/**
 * Keeps each provider's model list aligned with its own catalogue endpoint.
 * The persisted snapshot serves immediately; a failed fetch keeps it.
 */
export class Catalog {
  readonly #db: DatabaseSync
  readonly #providers: Map<string, { provider: Provider; config: ProviderConfig }>
  readonly #entries = new Map<string, Map<string, CatalogEntry>>()
  readonly #disabled = new Set<string>()
  readonly #disabledProviders = new Set<string>()
  readonly #inflight = new Map<string, Promise<RefreshResult>>()
  readonly #lastNotFoundRefresh = new Map<string, number>()
  #modelsDev: { index: ModelsDevIndex; at: number } | undefined
  #timer: NodeJS.Timeout | undefined
  #stopped = false
  /** Bumps on every change; drives the /v1/models ETag. */
  version = 0

  /** A listing change made outside the catalogue, such as a route. */
  touch(): void {
    this.version++
  }

  constructor(db: DatabaseSync, providers: Map<string, { provider: Provider; config: ProviderConfig }>) {
    this.#db = db
    this.#providers = providers
    for (const id of providers.keys()) this.#entries.set(id, new Map())
    const rows = db.prepare('SELECT provider, json, first_seen, last_seen FROM catalog').all() as Array<{
      provider: string
      json: string
      first_seen: number
      last_seen: number
    }>
    for (const row of rows) {
      const map = this.#entries.get(row.provider)
      if (!map) continue
      const model = JSON.parse(row.json) as CatalogModel
      map.set(model.id, { ...model, provider: row.provider, firstSeen: row.first_seen, lastSeen: row.last_seen })
    }
    const disabled = db.prepare('SELECT provider, model_id FROM disabled_models').all() as Array<{ provider: string; model_id: string }>
    for (const row of disabled) this.#disabled.add(disabledKey(row.provider, row.model_id))
    const off = db.prepare('SELECT provider FROM disabled_providers').all() as Array<{ provider: string }>
    for (const row of off) this.#disabledProviders.add(row.provider)
  }

  start(intervalMs: number): void {
    void this.refreshAll()
    this.#timer = setInterval(() => void this.refreshAll(), intervalMs)
    this.#timer.unref()
  }

  stop(): void {
    this.#stopped = true
    clearInterval(this.#timer)
  }

  list(provider?: string): CatalogListing[] {
    const ids = provider ? [provider] : [...this.#entries.keys()]
    return ids.flatMap(id =>
      [...(this.#entries.get(id)?.values() ?? [])].map(m => ({
        ...m,
        disabled: this.isDisabled(id, m.id),
        providerDisabled: this.isProviderDisabled(id),
      })))
  }

  get(provider: string, model: string): CatalogEntry | undefined {
    return this.#entries.get(provider)?.get(model)
  }

  /** The user turned this model off: it is neither listed nor served. */
  isDisabled(provider: string, model: string): boolean {
    return this.#disabled.has(disabledKey(provider, model))
  }

  setDisabled(provider: string, model: string, disabled: boolean): void {
    if (this.#disabled.has(disabledKey(provider, model)) === disabled) return
    if (disabled) {
      this.#db
        .prepare('INSERT OR IGNORE INTO disabled_models (provider, model_id, disabled_at) VALUES (?, ?, ?)')
        .run(provider, model, Date.now())
      this.#disabled.add(disabledKey(provider, model))
    } else {
      this.#db.prepare('DELETE FROM disabled_models WHERE provider = ? AND model_id = ?').run(provider, model)
      this.#disabled.delete(disabledKey(provider, model))
    }
    // A disabled change alters /v1/models, so the ETag must change and clients must refetch.
    this.touch()
  }

  /** The user turned this provider off: none of its models are listed or served. */
  isProviderDisabled(provider: string): boolean {
    return this.#disabledProviders.has(provider)
  }

  setProviderDisabled(provider: string, disabled: boolean): void {
    if (this.isProviderDisabled(provider) === disabled) return
    if (disabled) {
      this.#db
        .prepare('INSERT OR IGNORE INTO disabled_providers (provider, disabled_at) VALUES (?, ?)')
        .run(provider, Date.now())
      this.#disabledProviders.add(provider)
    } else {
      this.#db.prepare('DELETE FROM disabled_providers WHERE provider = ?').run(provider)
      this.#disabledProviders.delete(provider)
      // Automatic refreshes pause while a provider is off, so catch up on the way back on.
      void this.refresh(provider)
    }
    this.touch()
  }

  refreshAll(): Promise<RefreshResult[]> {
    return Promise.all(
      [...this.#providers.keys()]
        .filter(id => !this.isProviderDisabled(id))
        .map(id => this.refresh(id)),
    )
  }

  /** Refresh one provider; concurrent calls share one fetch. */
  refresh(provider: string): Promise<RefreshResult> {
    let pending = this.#inflight.get(provider)
    if (!pending) {
      pending = this.#refresh(provider).finally(() => this.#inflight.delete(provider))
      this.#inflight.set(provider, pending)
    }
    return pending
  }

  /** An upstream said "no such model": the catalogue may be stale. Debounced per provider. */
  noteModelNotFound(provider: string): void {
    const last = this.#lastNotFoundRefresh.get(provider) ?? 0
    if (Date.now() - last < NOT_FOUND_DEBOUNCE_MS) return
    this.#lastNotFoundRefresh.set(provider, Date.now())
    void this.refresh(provider)
  }

  async #refresh(id: string): Promise<RefreshResult> {
    const entry = this.#providers.get(id)
    if (!entry) return { provider: id, added: 0, removed: 0, changed: 0, error: 'unknown provider' }
    // Shutdown closes the database while a refresh may still be in flight.
    const stopped: RefreshResult = { provider: id, added: 0, removed: 0, changed: 0, error: 'stopped' }
    const now = Date.now()
    let models: CatalogModel[]
    try {
      models = await entry.provider.listModels(AbortSignal.timeout(30_000))
    } catch (error) {
      if (this.#stopped) return stopped
      const message = error instanceof Error ? error.message : String(error)
      this.#db
        .prepare(`INSERT INTO provider_state (provider, last_error, last_error_at) VALUES (?, ?, ?)
          ON CONFLICT (provider) DO UPDATE SET last_error = excluded.last_error, last_error_at = excluded.last_error_at`)
        .run(id, message, now)
      return { provider: id, added: 0, removed: 0, changed: 0, error: message }
    }
    if (this.#stopped) return stopped
    const index = await this.#modelsDevIndex()
    if (index) models = enrich(modelsDevKey(entry.config), models, index)
    const rules = entry.provider.priceMultipliers
    if (rules) models = models.map(m => (m.pricing && !m.pricing.multipliers ? { ...m, pricing: { ...m.pricing, multipliers: rules } } : m))
    if (this.#stopped) return stopped

    const current = this.#entries.get(id) ?? new Map<string, CatalogEntry>()
    const next = new Map<string, CatalogEntry>()
    const events: Array<[string, 'added' | 'removed' | 'changed']> = []
    for (const model of models) {
      const previous = current.get(model.id)
      if (!previous) events.push([model.id, 'added'])
      else if (JSON.stringify(strip(previous)) !== JSON.stringify(model)) events.push([model.id, 'changed'])
      next.set(model.id, { ...model, provider: id, firstSeen: previous?.firstSeen ?? now, lastSeen: now })
    }
    for (const modelId of current.keys()) if (!next.has(modelId)) events.push([modelId, 'removed'])

    const db = this.#db
    db.exec('BEGIN')
    try {
      db.prepare('DELETE FROM catalog WHERE provider = ?').run(id)
      const insert = db.prepare('INSERT INTO catalog (provider, model_id, json, first_seen, last_seen) VALUES (?, ?, ?, ?, ?)')
      for (const model of next.values()) insert.run(id, model.id, JSON.stringify(strip(model)), model.firstSeen, model.lastSeen)
      const event = db.prepare('INSERT INTO catalog_events (ts, provider, model_id, kind) VALUES (?, ?, ?, ?)')
      for (const [modelId, kind] of events) event.run(now, id, modelId, kind)
      db.prepare(`INSERT INTO provider_state (provider, last_refresh, last_error) VALUES (?, ?, NULL)
        ON CONFLICT (provider) DO UPDATE SET last_refresh = excluded.last_refresh, last_error = NULL`).run(id, now)
      db.exec('COMMIT')
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
    this.#entries.set(id, next)
    if (events.length) this.version++
    const count = (kind: string) => events.filter(([, k]) => k === kind).length
    return { provider: id, added: count('added'), removed: count('removed'), changed: count('changed') }
  }

  async #modelsDevIndex(): Promise<ModelsDevIndex | undefined> {
    if (this.#modelsDev && Date.now() - this.#modelsDev.at < MODELS_DEV_TTL_MS) return this.#modelsDev.index
    try {
      this.#modelsDev = { index: await fetchModelsDev(AbortSignal.timeout(30_000)), at: Date.now() }
    } catch {
      // Enrichment is optional; keep the stale index if there is one.
    }
    return this.#modelsDev?.index
  }
}

function disabledKey(provider: string, model: string): string {
  return `${provider}\u0000${model}`
}

function strip(entry: CatalogEntry | CatalogModel): CatalogModel {
  const { provider: _p, firstSeen: _f, lastSeen: _l, ...model } = entry as CatalogEntry
  return model
}
