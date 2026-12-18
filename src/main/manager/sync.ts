import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { execFile } from 'node:child_process'
import { parse as parseJson, modify, applyEdits } from 'jsonc-parser'
import { parse as parseToml, stringify as stringifyToml } from 'smol-toml'
import { COMPACT_SUFFIX, LAZY_TOOL_AGENTS, type AgentId, type AgentInfo, type AgentProfile, type AntigravityStatus, type SyncApplyOptions, type SyncChange, type SyncPreview, type SyncResult } from '../../shared/manager'
import { ManagerStore, atomicWrite, hash, readText, validatePathComponent } from './storage'
import { renderCodexToml, renderGeminiServers } from './vendor/renderers'
import { McpPreparation } from './mcp-preparation'
import { AntigravityClient } from './antigravity-client'
import { describeOwnedEdits, describeTextEdits } from './sync-diff'
import { dshOwnedServers, renderDshPatch } from './dsh-patch'
import { detectSurfaces } from '../surfaces'

const definitions: Array<[AgentId, string, string, AgentInfo['skillControl']]> = [
  ['claude', 'Claude Code', '.claude.json', 'native'], ['claude-desktop', 'Claude Desktop', 'AppData/Roaming/Claude/claude_desktop_config.json', 'none'],
  ['codex', 'Codex', '.codex/config.toml', 'native'], ['gemini', 'Gemini CLI', '.gemini/settings.json', 'native'],
  ['antigravity', 'Antigravity', '.gemini/config/mcp_config.json', 'native'], ['cursor', 'Cursor', '.cursor/mcp.json', 'shared'],
  ['cline', 'Cline', '.cline/data/settings/cline_mcp_settings.json', 'shared'], ['opencode', 'OpenCode', '.config/opencode/opencode.json', 'native'],
  ['zcode', 'ZCode', '.zcode/cli/config.json', 'shared'], ['copilot', 'Copilot CLI', '.copilot/mcp-config.json', 'shared'],
  // CLI and desktop app share these folders: one entry covers both.
  ['mistral', 'Mistral Vibe', '.vibe/config.toml', 'native'], ['kimi', 'Kimi Code', '.kimi-code/mcp.json', 'shared'],
  ['deepseek', 'DeepSeek Harness', '.dsh/cordis.patch.yml', 'shared'], ['pi', 'pi', '.pi/agent/mcp.json', 'shared']
]
/** Folders an environment variable can move; the client's files then sit directly in it. */
const ENV_ROOTS: Partial<Record<AgentId, string>> = { mistral: 'VIBE_HOME', kimi: 'KIMI_CODE_HOME', deepseek: 'DSH_HOME', pi: 'PI_CODING_AGENT_DIR' }
const NOTES: Partial<Record<AgentId, string>> = {
  cursor: 'Reads the shared skill folder itself. Cursor has no global instructions file: set User Rules in Cursor. Restart Cursor after sync.',
  mistral: 'Reads the shared skill folder itself; profile exclusions go to disabled_skills. New sessions pick up changes.',
  kimi: 'Reads the shared skill folder and the shared AGENTS.md itself. New sessions pick up changes.',
  deepseek: 'Reads the shared skill folder and the shared AGENTS.md itself. MCP servers go in a marked block of cordis.patch.yml.',
  pi: 'Reads the shared skill folder itself and reaches MCP tools through its codemode tool. Run /reload in open sessions.'
}
// Kimi Code and DeepSeek Harness also read ~/.agents/AGENTS.md, the shared file itself, so they need no copy.
const instructions: Partial<Record<AgentId, string>> = { claude: '.claude/CLAUDE.md', codex: '.codex/AGENTS.md', gemini: '.gemini/GEMINI.md', opencode: '.config/opencode/AGENTS.md', zcode: '.zcode/AGENTS.md', mistral: '.vibe/AGENTS.md', pi: '.pi/agent/AGENTS.md' }
const INSTRUCTIONS_START = '<!-- AI Usage shared instructions -->'
const INSTRUCTIONS_END = '<!-- /AI Usage shared instructions -->'
const SKILL_TARGET_ROOTS = ['.claude/skills', '.gemini/config/skills', '.gemini/antigravity-cli/skills'] as const
type FileChange = { file: string; before: string | null; after: string | null; target: string; encoding?: 'base64'; unmanagedConflict?: boolean; beforeMode?: number; afterMode?: number; waitFor?: string }
type Ledger = { hashes: Record<string, string>; names: string[]; baselines?: Record<string, string> }
/**
 * An MCP entry that launches AI Usage's own relay (aiu-mcp, or node + manager.mjs with --relay/--workspace).
 * Only AI Usage writes these, so they stay managed even when the ledger has lost their name.
 */
export function isAiUsageRelay(spec: any, runtime: { relay?: string; cli?: string } = {}): boolean {
  if (!spec || typeof spec !== 'object') return false
  const parts: string[] = (Array.isArray(spec.command) ? spec.command : [spec.command, ...(Array.isArray(spec.args) ? spec.args : [])]).map((v: unknown) => String(v ?? ''))
  if (!parts.includes('--relay') && !parts.includes('--workspace')) return false
  const base = (file: string): string => path.posix.basename(file.replace(/\\/g, '/')).toLowerCase()
  return /^aiu-mcp(?:\.exe)?$/.test(base(parts[0])) || parts.slice(0, 2).some(p => (!!runtime.cli && p === runtime.cli) || (!!runtime.relay && p === runtime.relay) || base(p) === 'manager.mjs')
}
/**
 * Whether a client that rewrites its settings file from memory is running. Claude Desktop keeps its
 * whole claude_desktop_config.json in memory and saves it back every time it stores a preference
 * (every few seconds while in use), so an MCP change written while it runs is undone moments later.
 * Seen on 2026-11-18: four removals in a row came back, each time pausing sync as an outside edit.
 * Windows: Electron holds its `lockfile` open while the app runs. macOS: look the main process up.
 */
export async function claudeDesktopOpen(configPath: string): Promise<boolean> {
  if (process.platform === 'win32') {
    const handle = await fs.open(path.join(path.dirname(configPath), 'lockfile'), 'r+').catch((e: NodeJS.ErrnoException) => e)
    if (handle instanceof Error) return handle.code === 'EBUSY'
    await handle.close(); return false
  }
  if (process.platform === 'darwin') return new Promise(resolve => execFile('pgrep', ['-f', '/Claude\\.app/Contents/MacOS/Claude$'], error => resolve(!error)))
  if (process.platform === 'linux') return new Promise(resolve => execFile('pgrep', ['-u', String(process.getuid?.() ?? ''), '-f', '(?:^|/)claude-desktop(?:\\s|$)|AnthropicClaude|/opt/Claude/'], error => resolve(!error)))
  return false
}
const stable = (v: any): string => JSON.stringify(v, (_key, value) => value && typeof value === 'object' && !Array.isArray(value) ? Object.fromEntries(Object.keys(value).sort().map(k => [k, value[k]])) : value)
const jsonOrEmpty = (text: string | null | undefined): string => text?.trim() ? text : '{}'
async function contents(file: FileChange): Promise<string | null> { if (!file.encoding) return readText(file.file); try { return (await fs.readFile(file.file)).toString('base64') } catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null; throw e } }
async function writeChange(file: FileChange, value: string | null, mode?: number): Promise<void> { if (value === null) await fs.rm(file.file, { force: true }); else { await atomicWrite(file.file, file.encoding ? Buffer.from(value, 'base64') : value); if (mode !== undefined) await fs.chmod(file.file, mode) } }
export class SyncEngine {
  private previews = new Map<string, { dto: SyncPreview; files: FileChange[]; names: string[]; lingering: Map<string, string[]>; unread: string[] }>()
  readonly antigravity: AntigravityClient
  /** Whether a client that saves its settings from memory is open (replaced in tests). */
  clientOpen: (agent: AgentId, configPath: string) => Promise<boolean> = (agent, configPath) => agent === 'claude-desktop' ? claudeDesktopOpen(configPath) : Promise.resolve(false)
  constructor(private store: ManagerStore, private home: string) { this.antigravity = new AntigravityClient(home) }
  private async complete(result: SyncResult): Promise<SyncResult> {
    const client = await this.antigravityStatus(!result.warnings.some(w => w.startsWith('Antigravity: cannot parse') || w.startsWith('Antigravity: invalid MCP server map')))
    if (client && client.state !== 'Loaded') result.warnings.push(`Antigravity: ${client.detail}`)
    return result
  }
  async antigravityStatus(refresh = false): Promise<AntigravityStatus | undefined> {
    const live = await this.antigravity.inspect(refresh)
    if (!live) return undefined
    const raw = await this.store.mcpRaw(), names = Object.keys(raw)
    const profile = this.store.config.profiles.find(p => p.id === this.store.config.activeProfiles.antigravity)
    const off = new Set(this.store.config.disabledMcp ?? [])
    const selected = names.filter(name => !off.has(name) && (!profile || profile.mcpNames.includes(name)))
    const configured = parseJson(jsonOrEmpty(await readText(path.join(this.home, '.gemini/config/mcp_config.json'))))?.mcpServers ?? {}
    const device = await new McpPreparation(this.store, this.home).statuses()
    const reported = new Map(live.servers.map(server => [server.name, server]))
    const servers = selected.map(name => {
      if (device[name]?.state === 'Needs setup') return { name, state: 'Needs setup', tools: 0, detail: device[name].detail }
      if (!configured[name]) return { name, state: 'Not synced', tools: 0, detail: 'Missing from Antigravity configuration. Check Sync warnings and selected profile.' }
      if (configured[name].disabled) return { name, state: 'Disabled', tools: 0, detail: 'Disabled in Antigravity. Sync agents to enable selected shared servers.' }
      return reported.get(name) ?? { name, state: 'Not loaded', tools: 0, detail: 'Configured but not reported by the client. Reload Antigravity, or start a fresh chat.' }
    })
    const excluded = names.filter(name => !selected.includes(name)).map(name => off.has(name) ? { name, state: 'Disabled', tools: 0, detail: 'Disabled for every agent in AI Usage → Shared library.' } : { name, state: 'Not selected', tools: 0, detail: 'Excluded by the active Antigravity profile. Use the standard shared profile to include it.' })
    return { ...live, expected: selected.length, libraryCount: names.length, servers: [...servers, ...excluded, ...live.servers.filter(server => !names.includes(server.name))] }
  }
  /** A client file under its home folder, or directly in the folder its environment variable names (real home only, so tests stay put). */
  private clientFile(id: AgentId, relative: string): string {
    const variable = ENV_ROOTS[id], moved = variable && this.home === os.homedir() ? process.env[variable]?.trim() : undefined
    return moved ? path.join(moved, path.basename(relative)) : path.join(this.home, relative)
  }
  async agents(): Promise<AgentInfo[]> {
    const supported = definitions
    return Promise.all(supported.map(async ([id, name, relative, skillControl]) => {
      const configPath = id === 'claude-desktop' && process.platform !== 'win32'
        ? path.join(this.home, process.platform === 'darwin' ? 'Library/Application Support/Claude/claude_desktop_config.json' : '.config/Claude/claude_desktop_config.json')
        : this.clientFile(id, relative)
      // The CLI or desktop app being installed counts too, before either has written its folder.
      const surfaces = this.home === os.homedir() ? detectSurfaces(id) : []
      const nativeApp = id === 'antigravity' && (await Promise.all((
        process.platform === 'darwin'
          ? [...['Antigravity.app', 'Antigravity IDE.app'].flatMap(name => [path.join('/Applications', name), path.join(this.home, 'Applications', name)]), path.join(this.home, '.gemini/antigravity'), path.join(this.home, '.gemini/antigravity-cli')]
          : process.platform === 'linux'
            ? ['/snap/antigravity/current', '/usr/share/antigravity', '/opt/antigravity', '/opt/Antigravity', path.join(this.home, '.config/Antigravity'), path.join(this.home, '.gemini/antigravity'), path.join(this.home, '.gemini/antigravity-cli')]
            : [path.join(this.home, 'AppData/Local/Programs/Antigravity'), path.join(this.home, '.gemini/antigravity')]
      ).map(file => fs.access(file).then(() => true, () => false)))).some(Boolean)
      const installed = !!await readText(configPath) || nativeApp || surfaces.some(s => s.detected) || await fs.access(path.dirname(configPath)).then(() => true, () => false)
      return { id, name, configPath, installed, skillControl, restartRequired: true, endpointSupport: ['claude', 'codex', 'opencode', 'claude-desktop'].includes(id), surfaces,
        note: NOTES[id] ?? (id === 'antigravity' ? 'Shared skills are copied to the native global skills folder. Restart after sync.' : skillControl === 'shared' ? 'Reads the shared skill library. Individual exclusions are not guaranteed by this client.' : skillControl === 'none' ? 'Skills are managed by the client separately.' : undefined) }
    }))
  }
  private async pruneEmptySkillDirs(removedFiles: readonly string[]): Promise<void> {
    if (!removedFiles.length) return
    const roots = SKILL_TARGET_ROOTS.map(rel => path.join(this.home, rel))
    // Sort deepest first so nested subdirectories (e.g. scripts/) disappear before the parent skill folder.
    const sorted = [...new Set(removedFiles)].sort((a, b) => b.length - a.length)
    for (const file of sorted) {
      const root = roots.find(r => file.startsWith(r + path.sep))
      if (!root) continue
      let dir = path.dirname(file)
      while (dir !== root && dir.startsWith(root + path.sep)) {
        const stat = await fs.lstat(dir).catch(() => null)
        if (!stat || !stat.isDirectory() || stat.isSymbolicLink()) break
        const entries = await fs.readdir(dir).catch(() => null)
        if (!entries || entries.length > 0) break
        await fs.rmdir(dir).catch(() => undefined)
        dir = path.dirname(dir)
      }
    }
  }
  private ledgerPath(): string { return path.join(this.store.data, 'sync-ledger.json') }
  /**
   * Skill files are compared by hash only; storing base64 binary assets in `baselines`
   * bloated sync-ledger.json to 65+ MB on machines with media-bearing skills.
   */
  private pruneSkillBaselines(ledger: Ledger): void {
    if (!ledger.baselines) return
    const norm = (value: string): string => process.platform === 'win32' ? value.toLowerCase() : value
    const roots = SKILL_TARGET_ROOTS.map(rel => norm(path.join(this.home, rel) + path.sep))
    for (const key of Object.keys(ledger.baselines)) {
      if (roots.some(root => norm(key).startsWith(root))) delete ledger.baselines[key]
    }
  }
  private async baseline(file: string, ledger: Ledger): Promise<string | undefined> {
    if (ledger.baselines?.[file] !== undefined) return ledger.baselines[file]
    // Older ledgers recorded only hashes. Recover their exact managed bytes from
    // local backups; do not silently adopt a file without a matching baseline.
    for (const name of await fs.readdir(path.join(this.store.data, 'backups')).catch(() => [])) {
      try { const entries = JSON.parse(await readText(path.join(this.store.data, 'backups', name)) ?? '[]'); const found = entries.find((v: any) => v.file === file && hash(v.after) === ledger.hashes[file]); if (found) return found.after } catch { /* unrelated backup */ }
    }
    return undefined
  }
  private async owned(text: string, file: string, managed: Set<string>, relays: 'keep' | 'drop' = 'keep'): Promise<string> {
    // DeepSeek Harness: only the marked block is AI Usage's; the rest of the YAML patch is the user's.
    if (/\.ya?ml$/.test(file)) return stable({ mcp: dshOwnedServers(text) })
    if (!/\.(json|toml)$/.test(file)) return text
    const doc: any = file.endsWith('.toml') ? parseToml(text) : (parseJson(jsonOrEmpty(text)) ?? {})
    const skills = new Set((await this.store.skills()).map(s => s.name))
    const select = (v: any, keys: Set<string>): any => Object.fromEntries(Object.entries(v ?? {}).filter(([k]) => keys.has(k)))
    // Mistral Vibe lists servers as an array of tables keyed by `name`.
    const servers = Array.isArray(doc.mcp_servers) ? Object.fromEntries(doc.mcp_servers.filter((e: any) => typeof e?.name === 'string').map(({ name, ...rest }: any) => [name, rest])) : doc.mcp_servers
    let mcp = select(servers ?? doc.mcp?.servers ?? doc.mcp ?? doc.mcpServers, managed)
    if (file === path.join(this.home, '.gemini/config/mcp_config.json')) mcp = Object.fromEntries(Object.entries(mcp).map(([name, value]) => {
      // Antigravity drops empty argument lists and owns its UI enable/disable toggle.
      // Preserve that toggle without treating its normalization as a launch edit.
      const { disabled: _disabled, ...launch } = value as Record<string, any>
      if (launch.command) launch.args ??= []
      return [name, launch]
    }))
    // An entry that still points at AI Usage's own relay is ours whatever variant it is (for
    // example the compact flag). A client that saves an older copy of its settings brings an
    // older variant back; that is not an outside edit and must not pause sync.
    mcp = Object.fromEntries(Object.entries(mcp).map(([name, value]) => {
      const args = (value as Record<string, any>)?.args
      return [name, Array.isArray(args) && (args.includes('--relay') || args.includes('--workspace')) ? { aiUsageRelay: true } : value]
    }))
    // Only AI Usage writes relay entries. One that appears or disappears is a client saving an
    // older copy of the file (Claude Desktop does this from memory), not a person's edit.
    if (relays === 'drop') mcp = Object.fromEntries(Object.entries(mcp).filter(([, value]) => !(value as any)?.aiUsageRelay))
    const root = path.join(this.store.pool, 'skills') + path.sep
    return stable({ mcp,
      skillOverrides: select(doc.skillOverrides, skills), disabled: [...(doc.skills?.disabled ?? []), ...(Array.isArray(doc.disabled_skills) ? doc.disabled_skills : [])].filter((n: string) => skills.has(n)).sort(),
      skillConfig: (doc.skills?.config ?? []).filter((v: any) => String(v.path ?? '').startsWith(root)), permission: select(doc.permission?.skill, skills) })
  }
  private async materializeSkills(disabled: string[], ledger: Ledger, files: FileChange[], warnings: string[], relative = '.gemini/config/skills', client = 'Antigravity'): Promise<void> {
    // A skill may still sit in the disabled folder until apply moves it: map each from its own root.
    let sourceRoot = this.store.skillRoot
    const targetRoot = path.join(this.home, relative), wanted = new Set<string>()
    if ((await fs.lstat(targetRoot).catch(() => null))?.isSymbolicLink()) { warnings.push(`${client}: global skill directory is linked; kept its existing link unchanged`); return }
    let total = 0
    const walk = async (directory: string): Promise<void> => {
      for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
        if (entry.name.startsWith('.') || ['node_modules', '__pycache__'].includes(entry.name) || entry.isSymbolicLink()) continue
        validatePathComponent(entry.name)
        const source = path.join(directory, entry.name), target = path.join(targetRoot, path.relative(sourceRoot, source))
        let parent = target, linked = false
        while (parent !== targetRoot) { if ((await fs.lstat(parent).catch(() => null))?.isSymbolicLink()) { linked = true; break }; parent = path.dirname(parent) }
        if (linked) { warnings.push(`${client}: preserved linked skill path ${target}`); continue }
        if (entry.isDirectory()) await walk(source)
        else if (entry.isFile()) {
          const bytes = await fs.readFile(source); total += bytes.length
          if (bytes.length > 8 * 1024 * 1024 || total > 64 * 1024 * 1024) throw new Error(`${client} skill sync exceeds 64 MiB or 8 MiB per file`)
          const change: FileChange = { file: target, before: null, after: bytes.toString('base64'), encoding: 'base64', target: `${client} skills` }
          change.before = await contents(change); wanted.add(target)
          if ((process.platform === 'darwin' || process.platform === 'linux') && /\.(sh|command)$/.test(entry.name)) {
            const targetStat = await fs.stat(target).catch(() => null)
            change.beforeMode = targetStat ? targetStat.mode & 0o777 : undefined
            if (change.before === null) change.beforeMode = undefined
            change.afterMode = (change.beforeMode ?? 0o600) | 0o100
          }
          if (change.before !== change.after || (change.afterMode !== undefined && change.beforeMode !== change.afterMode)) { change.unmanagedConflict = change.before !== null && change.before !== change.after && !ledger.hashes[target]; files.push(change) }
          else if (!ledger.hashes[target]) { /* Equal native files stay unmanaged until a reviewed edit. */ }
        }
      }
    }
    for (const skill of (await this.store.skills()).filter(s => s.valid && !disabled.includes(s.name))) { sourceRoot = path.dirname(path.dirname(skill.path)); await walk(path.dirname(skill.path)) }
    for (const file of Object.keys(ledger.hashes).filter(file => file.startsWith(targetRoot + path.sep) && !wanted.has(file))) {
      const change: FileChange = { file, before: null, after: null, encoding: 'base64', target: `${client} skills` }; change.before = await contents(change)
      if (change.before !== null) files.push(change)
    }
  }
  private async syncMarkedInstructions(file: string, include: boolean, targetLabel: string, files: FileChange[], warnings: string[]): Promise<void> {
    if (files.some(change => change.file === file)) return
    const existing = await readText(file), current = existing ?? ''
    let after: string
    if (!include) {
      if (!current.includes(INSTRUCTIONS_START)) return
      after = current
        .replace(/\n{0,2}<!-- AI Usage shared instructions -->[\s\S]*?<!-- \/AI Usage shared instructions -->\n?/g, (_match, offset: number) => offset === 0 ? '' : '\n')
        .replace(/^\n+/, '')
    } else {
      const source = path.join(this.store.pool, 'AGENTS.md'), text = await readText(source)
      if (text === null) {
        if (!warnings.some(w => w.includes('no shared AGENTS.md exists yet'))) warnings.push(`${targetLabel}: no shared AGENTS.md exists yet; existing instructions were kept`)
        return
      }
      if (await fs.realpath(file).catch(() => file) === await fs.realpath(source).catch(() => source)) return
      const block = `${INSTRUCTIONS_START}\n${text.trimEnd()}\n${INSTRUCTIONS_END}`
      if (current.includes(INSTRUCTIONS_START)) {
        after = current.replace(/<!-- AI Usage shared instructions -->[\s\S]*?<!-- \/AI Usage shared instructions -->/g, block)
      } else if (current.trim() === text.trim()) {
        // Upgrade an earlier unmarked full-file write instead of appending a second copy.
        after = block + '\n'
      } else {
        after = current.trimEnd() + (current.trim() ? '\n\n' : '') + block + '\n'
      }
    }
    if (after !== current) files.push({ file, before: existing, after, target: targetLabel })
  }
  private async antigravityInstructions(profile: AgentProfile | undefined, wantFor: (id: AgentId) => boolean, geminiInstalled: boolean, files: FileChange[], warnings: string[]): Promise<void> {
    const primary = path.join(this.home, '.gemini/config/GEMINI.md'), legacy = path.join(this.home, '.gemini/GEMINI.md')
    const target = await readText(primary) !== null ? primary : legacy
    const other = target === primary ? legacy : primary
    const targets = profile && !profile.instructions ? [primary, legacy] : [target, ...((await readText(other))?.includes(INSTRUCTIONS_START) ? [other] : [])]
    for (const file of targets) {
      const include = wantFor('antigravity') || (file === legacy && geminiInstalled && wantFor('gemini'))
      await this.syncMarkedInstructions(file, include, 'Antigravity instructions', files, warnings)
    }
  }
  async preview(): Promise<SyncPreview> {
    const raw = await this.store.mcpRaw(), names = Object.keys(raw), master: Record<string, any> = {}, setupWarnings: string[] = []
    const preparation = new McpPreparation(this.store, this.home)
    const disabledMcp = new Set(this.store.config.disabledMcp ?? []), compactMcp = new Set(this.store.config.compactMcp ?? [])
    for (const [name, spec] of Object.entries(raw)) {
      if (disabledMcp.has(name)) continue
      try { const resolved = await preparation.resolve(name, spec); if (resolved) master[name] = resolved; else setupWarnings.push(`${name}: needs local setup; omitted from client launch configuration until prepared`) }
      catch { setupWarnings.push(`${name}: invalid local launch or installation metadata; omitted until reviewed`) }
    }
    const runtime = JSON.parse(await readText(path.join(this.store.pool, 'manager-runtime.json')) ?? '{}')
    for (const name of Object.keys(master)) if (master[name].command || this.store.config.mcpAuth?.[name]?.enabled) {
      if (!runtime.node || !runtime.cli) throw new Error('Open the updated AI Usage app before syncing app-authenticated MCP servers')
      const workspace = master[name].args?.includes('--workspace')
      master[name] = runtime.relay ? { command: runtime.relay, args: workspace ? ['--workspace'] : ['--relay', name] } : { command: runtime.node, args: workspace ? [runtime.cli, '--workspace'] : [runtime.cli, '--relay', name] }
    }
    const ledger: Ledger = JSON.parse(await readText(this.ledgerPath()) ?? '{"hashes":{},"names":[]}')
    const managed = new Set([...ledger.names, ...names])
    const files: FileChange[] = [], warnings: string[] = [...setupWarnings]
    // Server names a client file still lists that this sync removes from it. If that file is not
    // written (skipped, or unreadable), the ledger must keep tracking those names for next time.
    const lingering = new Map<string, string[]>(), unread: string[] = []
    const agents = await this.agents()
    const installedIds = new Set(agents.filter(a => a.installed).map(a => a.id))
    const wantFor = (id: AgentId): boolean => {
      if (!installedIds.has(id)) return false
      const p = this.store.config.profiles.find(pr => pr.id === this.store.config.activeProfiles[id])
      return !p || p.instructions
    }
    const geminiInstructionTarget = path.join(this.home, '.gemini/GEMINI.md')
    const agyInstructionPrimary = path.join(this.home, '.gemini/config/GEMINI.md')
    const agyInstructionTarget = await readText(agyInstructionPrimary) !== null ? agyInstructionPrimary : geminiInstructionTarget
    const geminiUsesMarked = installedIds.has('antigravity') || (await readText(geminiInstructionTarget) ?? '').includes(INSTRUCTIONS_START)
    const add = async (file: string, after: string, target: string): Promise<void> => {
      if (files.some(f => f.file === file)) return
      const before = await readText(file)
      if (before !== after) files.push({ file, before, after, target })
    }
    for (const agent of agents.filter(a => a.installed)) {
      const profile = this.store.config.profiles.find(p => p.id === this.store.config.activeProfiles[agent.id])
      // Globally disabled skills are off for every agent, on top of the profile's own exclusions.
      const skillsOff = [...new Set([...(this.store.config.disabledSkills ?? []), ...(profile?.disabledSkills ?? [])])]
      // Global disables are enforced by moving the folder; only profile exclusions need client support.
      const profileOff = (profile?.disabledSkills ?? []).filter(name => !(this.store.config.disabledSkills ?? []).includes(name))
      // Skills and rules remain usable even when the client's MCP JSON needs repair.
      // Claude Code reads ~/.claude/skills, not the shared folder: give it its own copy.
      if (agent.id === 'claude') await this.materializeSkills(skillsOff, ledger, files, warnings, '.claude/skills', 'Claude Code')
      if (agent.id === 'antigravity') {
        await this.materializeSkills(skillsOff, ledger, files, warnings)
        if ((process.platform === 'darwin' || process.platform === 'linux') && await fs.access(path.join(this.home, '.gemini/antigravity-cli')).then(() => true, () => false)) await this.materializeSkills(skillsOff, ledger, files, warnings, '.gemini/antigravity-cli/skills')
        await this.antigravityInstructions(profile, wantFor, installedIds.has('gemini'), files, warnings)
      }
      const selected = profile ? new Set(profile.mcpNames) : new Set(names)
      // Compact relays replace a large tool list with search + call for clients that load every schema eagerly.
      const compactFor = (name: string, s: any): any => compactMcp.has(name) && !LAZY_TOOL_AGENTS.includes(agent.id) && Array.isArray(s.args) && s.args.includes('--relay') ? { ...s, args: s.args.map((a: string) => a === name ? name + COMPACT_SUFFIX : a) } : s
      const entries = Object.entries(master).filter(([n, s]) => selected.has(n) && (agent.id !== 'claude-desktop' || s.command)).map(([n, s]) => [n, compactFor(n, s)] as [string, any])
      const text = (await readText(agent.configPath))?.replace(/^\uFEFF/, '') ?? null
      if (agent.id === 'deepseek') {
        // A YAML patch layered on every DeepSeek Harness profile: AI Usage rewrites only its marked block.
        const after = renderDshPatch(text, entries, warnings)
        if (after !== null && after !== text) await add(agent.configPath, after, agent.name)
        if (profileOff.length) warnings.push(`${agent.name}: this profile's skill exclusions are not enforced; this client reads the whole shared skill folder`)
        continue
      }
      const toml = agent.id === 'codex' || agent.id === 'mistral'
      const errors: import('jsonc-parser').ParseError[] = []
      let doc: any
      try { doc = toml ? parseToml(text ?? '') : parseJson(jsonOrEmpty(text), errors, { allowTrailingComma: true }) }
      catch { errors.push({ error: 1, offset: 0, length: 0 }) }
      if (errors.length || !doc || typeof doc !== 'object' || Array.isArray(doc)) { unread.push(...ledger.names); warnings.push(`${agent.name}: cannot parse ${agent.configPath}; kept this client's files unchanged`); continue }
      const section = toml ? 'mcp_servers' : agent.id === 'opencode' ? 'mcp' : 'mcpServers'
      // Mistral Vibe: [[mcp_servers]] is an array of tables keyed by `name`.
      const vibeList: any[] | null | undefined = agent.id !== 'mistral' ? undefined : doc.mcp_servers === undefined ? [] : Array.isArray(doc.mcp_servers) ? doc.mcp_servers : null
      const old = agent.id === 'zcode' ? doc.mcp?.servers ?? {} : vibeList ? Object.fromEntries(vibeList.filter(e => typeof e?.name === 'string').map(e => [e.name, e])) : vibeList === null ? null : doc[section] ?? {}
      if (!old || typeof old !== 'object' || Array.isArray(old)) { unread.push(...ledger.names); warnings.push(`${agent.name}: invalid MCP server map in ${agent.configPath}; kept it unchanged`); continue }
      // Relay entries are AI Usage's even when an older sync lost track of their name.
      for (const [n, spec] of Object.entries(old)) if (!managed.has(n) && isAiUsageRelay(spec, runtime)) managed.add(n)
      const servers: Record<string, any> = Object.fromEntries(Object.entries(old).filter(([n]) => !managed.has(n) || (agent.id === 'codex' && n === 'node_repl')))
      const leaving = Object.keys(old).filter(n => managed.has(n) && !(agent.id === 'codex' && n === 'node_repl') && !(n in master))
      if (leaving.length) lingering.set(agent.configPath, leaving)
      for (const [name, s] of entries) {
        const local = !!s.command
        const base: any = local ? { command: s.command, args: s.args ?? [], ...(s.env ? { env: s.env } : {}) } : { url: s.url, ...(s.headers ? { headers: s.headers } : {}) }
        if (agent.id === 'codex') servers[name] = local ? { ...base, startup_timeout_sec: 120, tool_timeout_sec: 120 } : { url: s.url, ...(s.headers ? { http_headers: s.headers } : {}) }
        else if (agent.id === 'opencode') servers[name] = local ? { type: 'local', command: [s.command, ...(s.args ?? [])], ...(s.env ? { environment: s.env } : {}) } : { type: 'remote', ...base }
        else if (agent.id === 'antigravity') {
          // The selected managed profile is authoritative. A previous failed
          // setup must not leave its now-selected servers disabled forever.
          servers[name] = { ...(local ? base : { serverUrl: s.url, ...(s.headers ? { headers: s.headers } : {}) }), disabled: false }
          if (local && !servers[name].args.length) delete servers[name].args
        }
        else if (agent.id === 'cline') servers[name] = { ...base, ...(local ? {} : { type: 'streamableHttp' }), disabled: false, autoApprove: old[name]?.autoApprove ?? [] }
        else if (agent.id === 'copilot') servers[name] = { type: local ? 'local' : 'http', ...base, tools: old[name]?.tools ?? ['*'] }
        // Vibe splits a command string like a shell would; a one-item list keeps a path with spaces whole.
        else if (agent.id === 'mistral') servers[name] = { name, ...(local ? { transport: 'stdio', command: [s.command], args: s.args ?? [], ...(s.env ? { env: s.env } : {}) } : { transport: 'streamable-http', url: s.url, ...(s.headers ? { auth: { type: 'static', headers: s.headers } } : {}) }), ...(old[name]?.disabled_tools ? { disabled_tools: old[name].disabled_tools } : {}) }
        else if (agent.id === 'cursor') servers[name] = local ? { type: 'stdio', ...base } : base
        else if (agent.id === 'pi') servers[name] = { ...base, ...(old[name]?.exposure ? { exposure: old[name].exposure } : {}) }
        else servers[name] = { ...base, ...(agent.id === 'claude' && !local ? { type: 'http' } : {}) }
      }
      // ZCode's empty-list fallback reads the raw master. Explicit disabled entries
      // prevent it from trying foreign commands or excluded servers on this device.
      if (agent.id === 'zcode') for (const name of names.filter(n => !entries.some(([ready]) => ready === n))) servers[name] = { command: process.execPath, args: ['--version'], enabled: false, disabled: true }
      const resolved = entries.map(([name, s]) => ({ ...s, name, transport: s.command ? 'stdio' as const : 'http' as const, connectTimeout: 120_000, timeout: 120_000 }))
      if (agent.id === 'gemini') Object.assign(servers, renderGeminiServers(resolved).mcpServers)
      if (agent.id === 'codex') Object.assign(servers, (parseToml(renderCodexToml(resolved).content) as any).mcp_servers ?? {})
      if (agent.id === 'claude') {
        const settingsFile = path.join(this.home, '.claude/settings.json'), settingsText = await readText(settingsFile) ?? '{}', settings = parseJson(settingsText)
        const overrides = { ...(settings.skillOverrides ?? {}) }
        for (const skill of await this.store.skills()) { if (skillsOff.includes(skill.name)) overrides[skill.name] = 'off'; else if (overrides[skill.name] === 'off') delete overrides[skill.name] }
        await add(settingsFile, applyEdits(settingsText, modify(settingsText, ['skillOverrides'], overrides, { formattingOptions: { insertSpaces: true, tabSize: 2 } })).trimEnd() + '\n', 'Claude Code skills')
      }
      let after: string
      if (agent.id === 'codex') {
        doc[section] = servers
        if (profile || skillsOff.length || doc.skills?.config) {
          const root = path.join(this.store.pool, 'skills') + path.sep
          doc.skills ??= {}
          doc.skills.config = [...(doc.skills.config ?? []).filter((s: any) => !String(s.path ?? '').startsWith(root)), ...profileOff.map(name => ({ path: path.join(root, name, 'SKILL.md'), enabled: false }))]
        }
        after = stringifyToml(doc) + '\n'
      } else if (agent.id === 'mistral') {
        doc.mcp_servers = [...(vibeList ?? []).filter(e => typeof e?.name !== 'string' || !managed.has(e.name)), ...entries.map(([name]) => servers[name])]
        if (!doc.mcp_servers.length) delete doc.mcp_servers
        if (profile || skillsOff.length || doc.disabled_skills) {
          const shared = new Set((await this.store.skills()).map(s => s.name)), off = [...(Array.isArray(doc.disabled_skills) ? doc.disabled_skills : []).filter((name: string) => !shared.has(name)), ...skillsOff]
          if (off.length) doc.disabled_skills = off; else delete doc.disabled_skills
        }
        // Nothing to write and no file yet: do not create an empty settings file.
        if (text === null && !doc.mcp_servers && !doc.disabled_skills) continue
        after = stringifyToml(doc) + '\n'
      } else {
        const jsonSource = jsonOrEmpty(text)
        after = applyEdits(jsonSource, modify(jsonSource, agent.id === 'zcode' ? ['mcp', 'servers'] : [section], servers, { formattingOptions: { insertSpaces: true, tabSize: 2 } }))
        if (agent.id === 'gemini' && (profile || skillsOff.length || doc.skills?.disabled)) { const shared = new Set((await this.store.skills()).map(s => s.name)); after = applyEdits(after, modify(after, ['skills', 'disabled'], [...(doc.skills?.disabled ?? []).filter((name: string) => !shared.has(name)), ...skillsOff], { formattingOptions: { insertSpaces: true, tabSize: 2 } })) }
        if (agent.id === 'opencode' && (profile || skillsOff.length || doc.permission?.skill)) {
          const permission = { ...(doc.permission?.skill ?? {}) }
          for (const skill of await this.store.skills()) { if (skillsOff.includes(skill.name)) permission[skill.name] = 'deny'; else if (permission[skill.name] === 'deny') delete permission[skill.name] }
          after = applyEdits(after, modify(after, ['permission', 'skill'], permission, { formattingOptions: { insertSpaces: true, tabSize: 2 } }))
        }
        after = after.trimEnd() + '\n'
      }
      await add(agent.configPath, after, agent.name)
      const pending = files.find(f => f.file === agent.configPath)
      if (pending && await this.clientOpen(agent.id, agent.configPath)) pending.waitFor = agent.name
      if (agent.id === 'zcode' && profile && !Object.keys(servers).length && names.length) throw new Error('ZCode falls back to the master when its MCP list is empty; an empty MCP profile cannot be enforced')
      if (profileOff.length && agent.skillControl !== 'native') warnings.push(`${agent.name}: this profile's skill exclusions are not enforced; this client reads the whole shared skill folder`)
      if (agent.id === 'claude-desktop' && entries.length < selected.size) warnings.push('Claude Desktop: its settings file only accepts local servers, so remote servers that are not routed through AI Usage were left out. Add those in Claude Desktop under Settings → Connectors, or turn on Connect via AI Usage for them.')
      const relative = agent.id === 'antigravity' ? undefined : instructions[agent.id]
      if (relative && agent.id === 'gemini' && geminiUsesMarked) {
        const include = wantFor('gemini') || (agyInstructionTarget === geminiInstructionTarget && wantFor('antigravity'))
        await this.syncMarkedInstructions(geminiInstructionTarget, include, `${agent.name} instructions`, files, warnings)
      } else if (relative && (!profile || profile.instructions)) {
        const source = path.join(this.store.pool, 'AGENTS.md'), target = this.clientFile(agent.id, relative)
        if (agent.id === 'pi' && await readText(path.join(path.dirname(target), 'AGENTS.override.md')) !== null) warnings.push('pi: AGENTS.override.md in its agent folder takes the place of AGENTS.md, so pi will not see the shared instructions')
        const realTarget = await fs.realpath(target).catch(() => target), realSource = await fs.realpath(source).catch(() => source)
        const sourceText = await readText(source)
        if (sourceText === null) { warnings.push(`${agent.name}: no shared AGENTS.md exists yet; existing instructions were kept`) }
        else if (realTarget !== realSource) {
          await add(target, sourceText, `${agent.name} instructions`)
        }
      }
    }
    const skillRoots = SKILL_TARGET_ROOTS.map(rel => path.join(this.home, rel) + path.sep)
    const changes = await Promise.all(files.map(async f => {
      let conflict = !!f.unmanagedConflict || (!!ledger.hashes[f.file] && ledger.hashes[f.file] !== hash(f.before ?? ''))
      const action: SyncChange['action'] = f.before === null ? 'add' : f.after === null ? 'remove' : 'update'
      const root = f.encoding ? skillRoots.find(r => f.file.startsWith(r)) : undefined
      const skill = root ? f.file.slice(root.length).split(path.sep)[0] : undefined
      let planned: string[] | undefined
      if (!f.encoding && f.after !== null) {
        const toml = f.file.endsWith('.toml')
        try {
          planned = !/\.(json|toml|ya?ml)$/.test(f.file) ? describeTextEdits(f.before ?? '', f.after, 'plan')
            : describeOwnedEdits(await this.owned(toml ? (f.before ?? '') : jsonOrEmpty(f.before), f.file, managed), await this.owned(f.after, f.file, managed), 'plan')
        } catch { planned = undefined }
        if (planned && !planned.length) planned = ['Only formatting of AI Usage’s own entries changes; nothing you would notice']
      }
      let details: string[] | undefined
      if (conflict && !f.encoding && !f.unmanagedConflict) {
        const baseline = await this.baseline(f.file, ledger)
        if (baseline === undefined) details = ['AI Usage has no copy of what it last wrote here, so it cannot show the exact edit.']
        else if (!/\.(json|toml|ya?ml)$/.test(f.file)) details = describeTextEdits(baseline, f.before ?? '')
        else try {
          const was = await this.owned(baseline, f.file, managed), now = await this.owned(f.before ?? '', f.file, managed)
          conflict = was !== now && await this.owned(baseline, f.file, managed, 'drop') !== await this.owned(f.before ?? '', f.file, managed, 'drop')
          if (conflict) details = describeOwnedEdits(was, now)
        } catch { details = ['The file cannot be read as valid settings right now, for example a missing comma or bracket. Open it to check.'] }
      } else if (conflict && f.unmanagedConflict) details = ['This file already existed before AI Usage ever synced it. Syncing replaces its content.']
      else if (conflict && f.encoding) details = ['A file inside a synced skill folder was changed.']
      const summary = f.encoding ? (action === 'remove' ? 'Removes a file of a skill no longer in the shared library' : action === 'add' ? 'Copies a shared skill file' : 'Updates a shared skill file')
        : f.target.endsWith(' instructions') ? 'Writes the shared instructions' : 'Updates AI Usage’s entries; your other settings stay as they are'
      return { target: f.target, path: f.file, beforeHash: hash(f.before ?? ''), afterHash: hash(f.after ?? ''), changed: true, conflict, action, waitFor: f.waitFor, kind: f.encoding ? 'skill' as const : f.target.endsWith(' instructions') ? 'instructions' as const : 'settings' as const, skill, planned, details: conflict ? details : undefined, summary }
    }))
    const dto: SyncPreview = { id: randomUUID(), createdAt: Date.now(), warnings, changes }
    this.previews.clear(); this.previews.set(dto.id, { dto, files, names, lingering, unread }); return dto
  }
  /**
   * Writes a reviewed preview. `overwrite` lists edited-outside files the user chose to replace with
   * AI Usage's version; `skip` lists files to leave untouched this time (a skipped edited file stays
   * paused and is returned in `conflicts`).
   */
  async apply(id: string, replaceInstructions = false, options: SyncApplyOptions = {}): Promise<SyncResult> {
    const preview = this.previews.get(id)
    if (!preview || Date.now() - preview.dto.createdAt > 600_000) throw new Error('Preview expired; preview again')
    const skip = new Set(options.skip ?? []), overwrite = new Set(options.overwrite ?? [])
    // A client that saves its settings from memory would undo the write: leave its file for when it is closed.
    const files = preview.files.filter(f => !skip.has(f.file) && !f.waitFor)
    const waiting = preview.files.filter(f => !skip.has(f.file) && f.waitFor).map(f => f.file)
    const held = preview.dto.changes.filter(c => c.conflict && skip.has(c.path)).map(c => c.path)
    const conflicts = preview.dto.changes.filter(c => c.conflict && !skip.has(c.path) && !overwrite.has(c.path) && !(replaceInstructions && c.target.endsWith(' instructions'))).map(c => c.path)
    for (const file of files) {
      const current = await contents(file)
      const stat = file.beforeMode !== undefined ? await fs.stat(file.file).catch(() => null) : null
      if (current !== file.before || (file.beforeMode !== undefined && (!stat || (stat.mode & 0o777) !== file.beforeMode))) conflicts.push(file.file)
    }
    if (conflicts.length) return { changed: 0, conflicts: [...new Set(conflicts)], warnings: ['Files changed outside the manager. Review and adopt their current state before retrying.'] }
    // Globally disabled skills leave the shared folder, so clients that scan it stop seeing them.
    preview.dto.warnings.push(...await this.store.placeSkills(this.store.config.disabledSkills ?? []))
    if (!files.length) { this.previews.delete(id); return this.complete({ changed: 0, conflicts: held, warnings: preview.dto.warnings, ...(waiting.length ? { waiting } : {}) }) }
    const backupId = randomUUID(), backupPath = path.join(this.store.data, 'backups', backupId + '.json')
    await atomicWrite(backupPath, JSON.stringify(files))
    const applied: FileChange[] = []
    try { for (const file of files) { applied.push(file); await writeChange(file, file.after, file.afterMode) } }
    catch (error) { for (const file of applied.reverse()) await writeChange(file, file.before, file.beforeMode); throw error }
    await this.pruneEmptySkillDirs(files.filter(f => f.after === null).map(f => f.file))
    const ledger: Ledger = JSON.parse(await readText(this.ledgerPath()) ?? '{"hashes":{},"names":[]}')
    ledger.baselines ??= {}
    this.pruneSkillBaselines(ledger)
    for (const file of files) {
      if (file.after === null) { delete ledger.hashes[file.file]; delete ledger.baselines[file.file] }
      else {
        ledger.hashes[file.file] = hash(file.after)
        if (!file.encoding) ledger.baselines[file.file] = file.after
        else delete ledger.baselines[file.file]
      }
    }
    // Track what this sync actually wrote: the master as previewed, plus any removed name that a
    // file not written this time (skipped, unchanged-on-error or unreadable) still lists.
    const written = new Set(files.map(f => f.file)), kept = [...preview.lingering].filter(([file]) => !written.has(file)).flatMap(([, names]) => names)
    ledger.names = [...new Set([...preview.names, ...kept, ...preview.unread])]; await atomicWrite(this.ledgerPath(), JSON.stringify(ledger))
    this.previews.delete(id)
    return this.complete({ changed: files.length, conflicts: held, backupId, warnings: preview.dto.warnings, ...(waiting.length ? { waiting } : {}) })
  }
  /** Whether any client whose file waits (see apply) is still open. */
  async stillOpen(files: string[]): Promise<boolean> {
    for (const agent of (await this.agents()).filter(a => files.includes(a.configPath))) if (await this.clientOpen(agent.id, agent.configPath)) return true
    return false
  }
  async sync(replaceInstructions = false): Promise<SyncResult> {
    if (!replaceInstructions) return this.apply((await this.preview()).id)
    // A manual Import explicitly restores instructions. An unrelated MCP conflict
    // must not block that restore; preserve native instruction text and back it up.
    const instructions = await this.preview(), saved = this.previews.get(instructions.id)!
    saved.files = saved.files.filter(f => f.target.endsWith(' instructions'))
    saved.dto.changes = saved.dto.changes.filter(c => c.target.endsWith(' instructions'))
    const restored = await this.apply(instructions.id, true)
    if (restored.conflicts.length) return restored
    const remaining = await this.apply((await this.preview()).id)
    let backupId = remaining.backupId ?? restored.backupId
    if (remaining.backupId && restored.backupId) {
      const directory = path.join(this.store.data, 'backups')
      const first = JSON.parse((await readText(path.join(directory, restored.backupId + '.json')))!)
      const second = JSON.parse((await readText(path.join(directory, remaining.backupId + '.json')))!)
      backupId = randomUUID(); await atomicWrite(path.join(directory, backupId + '.json'), JSON.stringify([...first, ...second]))
    }
    return { ...remaining, changed: restored.changed + remaining.changed, backupId, warnings: [...new Set([...restored.warnings, ...remaining.warnings])] }
  }
  async adopt(id: string): Promise<SyncPreview> {
    const preview = this.previews.get(id)
    if (!preview || Date.now() - preview.dto.createdAt > 600_000) throw new Error('Preview expired; preview again')
    const ledger: Ledger = JSON.parse(await readText(this.ledgerPath()) ?? '{"hashes":{},"names":[]}')
    ledger.baselines ??= {}
    this.pruneSkillBaselines(ledger)
    for (const change of preview.files.filter(f => preview.dto.changes.some(c => c.path === f.file && c.conflict))) {
      const text = await contents(change) ?? ''
      ledger.hashes[change.file] = hash(text)
      if (!change.encoding) ledger.baselines[change.file] = text
      else delete ledger.baselines[change.file]
    }
    await atomicWrite(this.ledgerPath(), JSON.stringify(ledger)); return this.preview()
  }
  async restore(id: string): Promise<SyncResult> {
    if (!/^[\da-f-]{36}$/.test(id)) throw new Error('Invalid backup ID')
    const files: FileChange[] = JSON.parse(await readText(path.join(this.store.data, 'backups', id + '.json')) ?? 'null')
    if (!files) throw new Error('Backup not found')
    const conflicts: string[] = []
    for (const file of files) {
      const current = await contents(file)
      const stat = file.afterMode !== undefined ? await fs.stat(file.file).catch(() => null) : null
      if (current !== file.after || (file.afterMode !== undefined && (!stat || (stat.mode & 0o777) !== file.afterMode))) conflicts.push(file.file)
    }
    if (conflicts.length) return { changed: 0, conflicts, warnings: ['Restore refused because files have newer edits'] }
    const restored: FileChange[] = []
    try { for (const file of files) { restored.push(file); await writeChange(file, file.before, file.beforeMode) } }
    catch (error) { for (const file of restored.reverse()) await writeChange(file, file.after, file.afterMode); throw error }
    await this.pruneEmptySkillDirs(files.filter(f => f.before === null).map(f => f.file))
    const ledger: Ledger = JSON.parse(await readText(this.ledgerPath()) ?? '{"hashes":{},"names":[]}')
    for (const file of files) { delete ledger.hashes[file.file]; if (ledger.baselines) delete ledger.baselines[file.file] }
    await atomicWrite(this.ledgerPath(), JSON.stringify(ledger))
    return this.complete({ changed: files.length, conflicts: [], warnings: [] })
  }
}
