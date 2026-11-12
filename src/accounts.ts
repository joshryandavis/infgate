import type { Account, Provider } from './providers/types.ts'

export interface AccountSnapshot {
  account?: Account
  error?: string
  /** Epoch ms of the last attempt. */
  at: number
}

const TTL_MS = 60_000

/**
 * Account state per provider, fetched at most once a minute. Reads return the
 * last snapshot immediately and refresh it in the background when stale.
 */
export class Accounts {
  readonly #providers: Map<string, Provider>
  readonly #snapshots = new Map<string, AccountSnapshot>()
  readonly #inflight = new Map<string, Promise<void>>()

  constructor(providers: Map<string, Provider>) {
    this.#providers = providers
  }

  /** Current snapshot; waits only when there is none yet. */
  async get(id: string): Promise<AccountSnapshot | undefined> {
    const provider = this.#providers.get(id)
    if (!provider?.account) return undefined
    const snapshot = this.#snapshots.get(id)
    if (!snapshot) await this.refresh(id)
    else if (Date.now() - snapshot.at > TTL_MS) void this.refresh(id)
    return this.#snapshots.get(id)
  }

  /** Fetch now; concurrent calls share one request. */
  refresh(id: string): Promise<void> {
    const provider = this.#providers.get(id)
    if (!provider?.account) return Promise.resolve()
    let pending = this.#inflight.get(id)
    if (!pending) {
      pending = provider
        .account(AbortSignal.timeout(15_000))
        .then(
          account => void this.#snapshots.set(id, { account, at: Date.now() }),
          error => {
            const previous = this.#snapshots.get(id)
            this.#snapshots.set(id, {
              ...(previous?.account ? { account: previous.account } : {}),
              error: error instanceof Error ? error.message : String(error),
              at: Date.now(),
            })
          },
        )
        .finally(() => this.#inflight.delete(id))
      this.#inflight.set(id, pending)
    }
    return pending
  }
}
