import { defineConfig } from 'vitest/config'

// integrations/* are separate packages with their own test runs.
export default defineConfig({ test: { testTimeout: 10_000, include: ['test/**/*.{spec,test}.ts'] } })
