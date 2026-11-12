import { expect, it } from 'vitest'
import { parseConfig } from '../src/config.ts'

it('refuses to listen anywhere but loopback', () => {
  expect(() => parseConfig('host = "0.0.0.0"')).toThrow(/loopback|127\.0\.0\.1/)
  expect(parseConfig('host = "localhost"').host).toBe('localhost')
  expect(parseConfig('').host).toBe('127.0.0.1')
})
