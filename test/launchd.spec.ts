import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, expect, test } from 'vitest'
import { renderPlist } from '../src/launchd.ts'

const dir = mkdtempSync(join(tmpdir(), 'infgate-plist-'))
afterAll(() => rmSync(dir, { recursive: true, force: true }))

const plist = () =>
  renderPlist({
    node: '/opt/homebrew/bin/node',
    cli: '/Users/a & b/<infgate>/src/cli.ts',
    logDir: '/Users/a/Library/Logs/infgate',
    home: '/Users/a',
    path: '/opt/homebrew/bin:/usr/bin',
    infgateHome: '/tmp/"x"',
  })

test('renderPlist escapes values and sets the expected keys', () => {
  const xml = plist()
  expect(xml).toContain('<key>Label</key><string>dev.infgate</string>')
  expect(xml).toContain('<string>/Users/a &amp; b/&lt;infgate&gt;/src/cli.ts</string>')
  expect(xml).toContain('<string>serve</string>')
  expect(xml).toContain('<key>RunAtLoad</key><true/>')
})

test.skipIf(process.platform !== 'darwin')('renderPlist passes plutil', () => {
  const file = join(dir, 'dev.infgate.plist')
  writeFileSync(file, plist())
  execFileSync('plutil', ['-lint', file])
  const parsed = JSON.parse(execFileSync('plutil', ['-convert', 'json', '-o', '-', file], { encoding: 'utf8' }))
  expect(parsed).toEqual({
    Label: 'dev.infgate',
    ProgramArguments: ['/opt/homebrew/bin/node', '/Users/a & b/<infgate>/src/cli.ts', 'serve'],
    RunAtLoad: true,
    KeepAlive: { SuccessfulExit: false },
    ProcessType: 'Background',
    EnvironmentVariables: { HOME: '/Users/a', PATH: '/opt/homebrew/bin:/usr/bin', INFGATE_HOME: '/tmp/"x"' },
    StandardOutPath: '/Users/a/Library/Logs/infgate/infgate.log',
    StandardErrorPath: '/Users/a/Library/Logs/infgate/infgate.log',
  })
})
