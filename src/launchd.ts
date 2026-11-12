import { execFileSync } from 'node:child_process'
import { accessSync, constants, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, platform } from 'node:os'
import { delimiter, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { paths } from './config.ts'

export const LABEL = 'dev.infgate'

export function plistPath(): string {
  return join(homedir(), 'Library', 'LaunchAgents', `${LABEL}.plist`)
}

export function logPath(): string {
  return join(paths().logs, 'infgate.log')
}

export interface PlistOptions {
  node: string
  cli: string
  logDir: string
  home: string
  path: string
  infgateHome?: string
}

const escape = (value: string) =>
  value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;')
const str = (value: string) => `<string>${escape(value)}</string>`

export function renderPlist(o: PlistOptions): string {
  const env: Record<string, string> = { HOME: o.home, PATH: o.path }
  if (o.infgateHome) env.INFGATE_HOME = o.infgateHome
  const log = join(o.logDir, 'infgate.log')
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>${str(LABEL)}
  <key>ProgramArguments</key>
  <array>${[o.node, o.cli, 'serve'].map(str).join('')}</array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key>
  <dict><key>SuccessfulExit</key><false/></dict>
  <key>ProcessType</key>${str('Background')}
  <key>EnvironmentVariables</key>
  <dict>${Object.entries(env).map(([k, v]) => `<key>${escape(k)}</key>${str(v)}`).join('')}</dict>
  <key>StandardOutPath</key>${str(log)}
  <key>StandardErrorPath</key>${str(log)}
</dict>
</plist>
`
}

/** First `node` on PATH, kept as the symlink (e.g. /opt/homebrew/bin/node) so Homebrew upgrades don't break the agent. */
export function nodePath(): string {
  for (const dir of (process.env.PATH ?? '').split(delimiter)) {
    if (!dir) continue
    const candidate = join(dir, 'node')
    try {
      accessSync(candidate, constants.X_OK)
      return candidate
    } catch {}
  }
  return process.execPath
}

export function cliPath(): string {
  return fileURLToPath(new URL('./cli.ts', import.meta.url))
}

/** launchd is macOS only; say so instead of failing with ENOENT. */
function requireMac(): void {
  if (platform() !== 'darwin') throw new Error('infgate service commands use launchd, which is macOS only; run `infgate serve` instead')
}

const domain = () => `gui/${process.getuid?.() ?? 501}`
const target = () => `${domain()}/${LABEL}`

function launchctl(args: string[], ignoreFailure = false): string {
  try {
    return execFileSync('launchctl', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  } catch (err) {
    if (ignoreFailure) return ''
    throw err
  }
}

export function install(): string {
  requireMac()
  const logDir = paths().logs
  mkdirSync(logDir, { recursive: true })
  const plist = plistPath()
  mkdirSync(join(plist, '..'), { recursive: true })
  const options: PlistOptions = { node: nodePath(), cli: cliPath(), logDir, home: homedir(), path: process.env.PATH ?? '/usr/bin:/bin' }
  if (process.env.INFGATE_HOME) options.infgateHome = process.env.INFGATE_HOME
  writeFileSync(plist, renderPlist(options))
  launchctl(['bootout', target()], true)
  launchctl(['bootstrap', domain(), plist])
  return plist
}

export function uninstall(): void {
  requireMac()
  launchctl(['bootout', target()], true)
  rmSync(plistPath(), { force: true })
}

export interface ServiceStatus {
  loaded: boolean
  running: boolean
  pid?: number
}

export function status(): ServiceStatus {
  const out = launchctl(['print', target()], true)
  if (!out) return { loaded: false, running: false }
  const pid = /^\s*pid = (\d+)/m.exec(out)?.[1]
  const result: ServiceStatus = { loaded: true, running: /^\s*state = running/m.test(out) }
  if (pid) result.pid = Number(pid)
  return result
}

export function start(): void {
  requireMac()
  if (status().loaded) launchctl(['kickstart', target()])
  else launchctl(['bootstrap', domain(), plistPath()])
}

export function stop(): void {
  requireMac()
  launchctl(['bootout', target()])
}

export function restart(): void {
  requireMac()
  launchctl(['kickstart', '-k', target()])
}
