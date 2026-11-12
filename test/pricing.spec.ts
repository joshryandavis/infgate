import { describe, expect, it } from 'vitest'
import { priceFactor } from '../src/pricing.ts'
import { DEEPSEEK_PEAK } from '../src/providers/deepseek.ts'

const at = (iso: string) => new Date(iso)

describe('priceFactor', () => {
  it('applies the DeepSeek peak windows on weekdays only', () => {
    // 2026-11-09 is a Monday.
    expect(priceFactor(DEEPSEEK_PEAK, at('2026-11-09T01:00:00Z'))).toBe(2)
    expect(priceFactor(DEEPSEEK_PEAK, at('2026-11-09T03:59:00Z'))).toBe(2)
    expect(priceFactor(DEEPSEEK_PEAK, at('2026-11-09T04:00:00Z'))).toBe(1)
    expect(priceFactor(DEEPSEEK_PEAK, at('2026-11-09T09:30:00Z'))).toBe(2)
    expect(priceFactor(DEEPSEEK_PEAK, at('2026-11-09T10:00:00Z'))).toBe(1)
    expect(priceFactor(DEEPSEEK_PEAK, at('2026-11-08T07:00:00Z'))).toBe(1) // Sunday
  })

  it('handles date rules and the absence of rules', () => {
    const rules = [{ when: { date: { gte: '2026-12-01' } }, factor: 2 }]
    expect(priceFactor(rules, at('2026-11-30T23:59:00Z'))).toBe(1)
    expect(priceFactor(rules, at('2026-12-01T00:00:00Z'))).toBe(2)
    expect(priceFactor(undefined, at('2026-12-01T00:00:00Z'))).toBe(1)
  })
})
