import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

const exec = promisify(execFile)
type Method = 'GetMcpServerStates' | 'GetAllSkills' | 'RefreshMcpServers' | 'GetUserStatus' | 'RetrieveUserQuotaSummary'
type Endpoint = { port: number; csrf: string; checkedAt: number }
let cached: Endpoint | undefined
let discovery: Promise<Endpoint | undefined> | undefined

async function request(endpoint: Endpoint, method: Method): Promise<any> {
  const response = await fetch(`http://127.0.0.1:${endpoint.port}/exa.language_server_pb.LanguageServerService/${method}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Connect-Protocol-Version': '1',
      'X-Codeium-Csrf-Token': endpoint.csrf
    },
    body: method === 'RetrieveUserQuotaSummary' ? JSON.stringify({ request: {}, forceRefresh: true }) : '{}',
    signal: AbortSignal.timeout(5000),
    redirect: 'error'
  })
  if (!response.ok) throw new Error(`Antigravity local API: HTTP ${response.status}`)
  return response.json()
}
async function probe(csrf: string, ports: number[]): Promise<Endpoint | undefined> {
  for (const port of ports) {
    const endpoint = { port, csrf, checkedAt: Date.now() }
    try { await request(endpoint, 'GetMcpServerStates'); return endpoint } catch { /* Try GetUserStatus before skipping port. */ }
    try { await request(endpoint, 'GetUserStatus'); return endpoint } catch { /* The HTTPS listener is not the JSON API. */ }
  }
}
function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === 'EPERM'
  }
}
/**
 * Antigravity 2.40+ Hub (Windows, macOS, Linux) writes `{ pid, httpPort, csrfToken }`
 * to `~/.gemini/antigravity/daemon/hub_<port>.json` instead of passing `--csrf_token` on argv.
 * Checking live hub metadata first works cross-platform in a few milliseconds without spawning shells.
 */
export async function discoverDaemonHubs(
  dir = path.join(os.homedir(), '.gemini', 'antigravity', 'daemon'),
  alive: (pid: number) => boolean = isPidAlive,
  probeFn: (csrf: string, ports: number[]) => Promise<Endpoint | undefined> = probe
): Promise<Endpoint | undefined> {
  const names = (await fs.readdir(dir).catch(() => [])).filter(f => /^hub_\d+\.json$/.test(f))
  if (!names.length) return undefined
  const entries = (await Promise.all(names.map(async file => {
    const full = path.join(dir, file)
    try {
      const [stat, raw] = await Promise.all([fs.stat(full), fs.readFile(full, 'utf8')])
      const info = JSON.parse(raw)
      const pid = Number(info?.pid), port = Number(info?.httpPort)
      if (!alive(pid) || typeof info?.csrfToken !== 'string' || !info.csrfToken || !Number.isInteger(port) || port <= 0 || port >= 65536) return null
      return { mtimeMs: stat.mtimeMs, port, csrf: info.csrfToken as string }
    } catch { return null }
  }))).filter((e): e is { mtimeMs: number; port: number; csrf: string } => e !== null)
  entries.sort((a, b) => b.mtimeMs - a.mtimeMs)
  for (const entry of entries) {
    const found = await probeFn(entry.csrf, [entry.port])
    if (found) return found
  }
}
async function discoverMac(): Promise<Endpoint | undefined> {
  const { stdout } = await exec('/bin/ps', ['-ax', '-o', 'uid=,pid=,command='], { timeout: 5000, maxBuffer: 2 * 1024 * 1024 })
  for (const line of stdout.split('\n')) {
    const match = line.trim().match(/^(\d+)\s+(\d+)\s+(.*)$/)
    if (!match || Number(match[1]) !== process.getuid?.() || !/^(?:\/Applications\/|\/Users\/[^/]+\/Applications\/)Antigravity[^/]*\.app\/Contents\/.*\/language_server(?:_macos_(?:arm|arm64|x64))?\b/.test(match[3])) continue
    const csrf = match[3].match(/--csrf_token(?:=|\s+)(\S+)/)?.[1]
    if (!csrf) {
      const hub = await readDaemonHub(Number(match[2]))
      if (!hub) continue
      const found = await probe(hub.csrf, [hub.port])
      if (found) return found
      continue
    }
    const listeners = await exec('/usr/sbin/lsof', ['-a', '-p', match[2], '-iTCP', '-sTCP:LISTEN', '-nP', '-Fn'], { timeout: 5000, maxBuffer: 64 * 1024 }).catch(() => ({ stdout: '' }))
    const ports = [...new Set([...listeners.stdout.matchAll(/^n(?:127\.0\.0\.1|\[::1\]|\*):(\d+)$/gm)].map(m => Number(m[1])))].filter(port => port > 0 && port < 65536)
    const found = await probe(csrf, ports)
    if (found) return found
  }
}
/** Windows: the current user's installed language_server.exe, its CSRF token and loopback listeners. */
async function discoverWindows(): Promise<Endpoint | undefined> {
  const local = (process.env.LOCALAPPDATA ?? path.join(os.homedir(), 'AppData', 'Local')).toLowerCase()
  const { stdout } = await exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', "Get-CimInstance Win32_Process -Filter \"Name='language_server.exe'\" | Select-Object ProcessId,ExecutablePath,CommandLine | ConvertTo-Json -Compress"], { timeout: 10_000, maxBuffer: 1024 * 1024, windowsHide: true })
  if (!stdout.trim()) return undefined
  const list = ([] as Array<{ ProcessId: number; ExecutablePath?: string; CommandLine?: string }>).concat(JSON.parse(stdout))
  const servers = list.filter(p => p.ExecutablePath?.toLowerCase().startsWith(path.join(local, 'programs') + path.sep) && /antigravity/i.test(p.ExecutablePath))
  if (!servers.length) return undefined
  const { stdout: table } = await exec('netstat.exe', ['-ano', '-p', 'TCP'], { timeout: 10_000, maxBuffer: 4 * 1024 * 1024, windowsHide: true })
  for (const server of servers) {
    const csrf = server.CommandLine?.match(/--csrf_token(?:=|\s+)(\S+)/)?.[1]
    if (!csrf) {
      const hub = await readDaemonHub(server.ProcessId)
      if (!hub) continue
      const found = await probe(hub.csrf, [hub.port])
      if (found) return found
      continue
    }
    const ports = [...new Set([...table.matchAll(/^\s*TCP\s+127\.0\.0\.1:(\d+)\s+\S+\s+LISTENING\s+(\d+)\s*$/gm)].filter(m => Number(m[2]) === server.ProcessId).map(m => Number(m[1])))]
    const found = await probe(csrf, ports)
    if (found) return found
  }
}
export async function readDaemonHub(pid: number, dir = path.join(os.homedir(), '.gemini', 'antigravity', 'daemon')): Promise<{ port: number; csrf: string } | undefined> {
  const files = await fs.readdir(dir).catch(() => [])
  for (const file of files) {
    if (!/^hub_\d+\.json$/.test(file)) continue
    try {
      const info = JSON.parse(await fs.readFile(path.join(dir, file), 'utf8'))
      const port = Number(info?.httpPort)
      if (Number(info?.pid) !== pid || typeof info?.csrfToken !== 'string' || !info.csrfToken || !Number.isInteger(port) || port <= 0 || port >= 65536) continue
      return { port, csrf: info.csrfToken }
    } catch { /* Ignore invalid or transient daemon metadata files. */ }
  }
}

/** Linux: current user's installed Antigravity language_server, its CSRF token and loopback listeners. */
async function discoverLinux(): Promise<Endpoint | undefined> {
  const { stdout } = await exec('ps', ['-ax', '-o', 'uid=,pid=,command='], { timeout: 5000, maxBuffer: 2 * 1024 * 1024 })
  for (const line of stdout.split('\n')) {
    const match = line.trim().match(/^(\d+)\s+(\d+)\s+(.*)$/)
    if (!match || Number(match[1]) !== process.getuid?.()) continue
    const command = match[3]
    const exe = command.split(/\s+/)[0] ?? ''
    if (!/antigravity/i.test(exe) || !/(?:^|\/)language_server(?:_linux_(?:x64|arm64|arm))?$/.test(exe)) continue
    const pid = match[2]
    const csrf = command.match(/--csrf_token(?:=|\s+)(\S+)/)?.[1]
    if (!csrf) {
      const hub = await readDaemonHub(Number(pid))
      if (!hub) continue
      const found = await probe(hub.csrf, [hub.port])
      if (found) return found
      continue
    }
    let ports: number[] = []
    const ss = await exec('ss', ['-H', '-ltnp'], { timeout: 5000, maxBuffer: 256 * 1024 }).catch(() => null)
    if (ss?.stdout) {
      const pidTag = new RegExp(`\\bpid=${pid}\\b`)
      ports = [...new Set(ss.stdout.split('\n').filter(l => pidTag.test(l)).flatMap(l => {
        const m = l.match(/\s(?:127\.0\.0\.1|\[::1\]|\*|0\.0\.0\.0):(\d+)\s/)
        return m ? [Number(m[1])] : []
      }))].filter(port => port > 0 && port < 65536)
    }
    if (!ports.length) {
      const listeners = await exec('lsof', ['-a', '-p', pid, '-iTCP', '-sTCP:LISTEN', '-nP', '-Fn'], { timeout: 5000, maxBuffer: 64 * 1024 }).catch(() => ({ stdout: '' }))
      ports = [...new Set([...listeners.stdout.matchAll(/^n(?:127\.0\.0\.1|\[::1\]|\*):(\d+)$/gm)].map(m => Number(m[1])))].filter(port => port > 0 && port < 65536)
    }
    const found = await probe(csrf, ports)
    if (found) return found
  }
}
async function discover(): Promise<Endpoint | undefined> {
  const hub = await discoverDaemonHubs()
  if (hub) return hub
  return process.platform === 'win32' ? discoverWindows() : process.platform === 'linux' ? discoverLinux() : discoverMac()
}
// Windows uses the local server only for quotas; MCP status there still comes from the config files.
const WINDOWS_METHODS: ReadonlySet<Method> = new Set(['GetUserStatus', 'RetrieveUserQuotaSummary'])
/** Only the current user's installed Antigravity client, with no prompts or tool actions. */
export async function antigravityRpc(method: Method): Promise<any | undefined> {
  if (!(process.platform === 'darwin' || process.platform === 'linux' || (process.platform === 'win32' && WINDOWS_METHODS.has(method))) || process.env.AIU_PROFILE || (process.env.AIU_HOME && process.env.AIU_HOME !== os.homedir())) return undefined
  try {
    if (!cached || Date.now() - cached.checkedAt > 60_000) {
      discovery ??= discover().finally(() => { discovery = undefined })
      cached = await discovery
    }
    if (!cached) return undefined
    return await request(cached, method)
  } catch { cached = undefined; return undefined }
}
