/**
 * Time-dependent price multipliers, in OpenCode's catalogue rule shape:
 * `{ when, factor }` where `when` combines `utc_days`, `utc_hours`, `date`
 * conditions with `all` / `any`. Providers without such data in their
 * catalogue (DeepSeek) declare their published schedule in the same shape.
 */

export interface PriceCondition {
  utc_days?: { in: string[] }
  utc_hours?: { gte?: string; lt?: string }
  date?: { gte?: string; lt?: string }
  all?: PriceCondition[]
  any?: PriceCondition[]
}

export interface PriceMultiplier {
  when: PriceCondition
  factor: number
}

const DAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat']

/** True when every condition present on `c` holds at `at`. */
export function matches(c: PriceCondition, at: Date): boolean {
  if (c.utc_days && !c.utc_days.in.includes(DAYS[at.getUTCDay()]!)) return false
  if (c.utc_hours) {
    const hhmm = at.toISOString().slice(11, 16)
    if (c.utc_hours.gte && hhmm < c.utc_hours.gte) return false
    if (c.utc_hours.lt && hhmm >= c.utc_hours.lt) return false
  }
  if (c.date) {
    const day = at.toISOString().slice(0, 10)
    if (c.date.gte && day < c.date.gte) return false
    if (c.date.lt && day >= c.date.lt) return false
  }
  if (c.all && !c.all.every(x => matches(x, at))) return false
  if (c.any && !c.any.some(x => matches(x, at))) return false
  return true
}

/** Product of the factors of every rule matching `at`. */
export function priceFactor(rules: readonly PriceMultiplier[] | undefined, at: Date): number {
  return (rules ?? []).reduce((factor, rule) => (matches(rule.when, at) ? factor * rule.factor : factor), 1)
}
