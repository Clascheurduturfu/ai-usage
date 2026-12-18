import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { antigravityBinaryCandidates, stateDbPath } from '../src/main/antigravity-quota'
import { readDaemonHub } from '../src/main/antigravity-rpc'
import { AgentLauncher } from '../src/main/manager/launch'
import { ManagerStore, Vault, atomicWrite } from '../src/main/manager/storage'
import { SyncEngine } from '../src/main/manager/sync'
import { configBasePath, defaultRoots, userDataPath } from '../src/main/paths'
import { copilotRoot } from '../src/main/providers/copilot'
import { cursorStateDb } from '../src/main/providers/cursor'
import { detectSurfaces, resetSurfaceCache } from '../src/main/surfaces'
import type { Settings } from '../src/shared/types'

const roots: string[] = []
const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!
const savedEnv = { ...process.env }

function setPlatform(value: NodeJS.Platform): void {
  Object.defineProperty(process, 'platform', { value, configurable: true })
}

function tmp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  roots.push(dir)
  return dir
}

afterEach(async () => {
  Object.defineProperty(process, 'platform', originalPlatform)
  for (const key of ['AIU_PROFILE', 'AIU_HOST_EXE', 'XDG_DATA_HOME', 'XDG_CONFIG_HOME']) {
    if (savedEnv[key] === undefined) delete process.env[key]
    else process.env[key] = savedEnv[key]
  }
  resetSurfaceCache()
  for (const root of roots.splice(0)) await fsp.rm(root, { recursive: true, force: true })
})

describe('Linux paths and XDG resolution', () => {
  it('resolves XDG data and config paths on Linux and ignores relative XDG vars', () => {
    setPlatform('linux')
    delete process.env.AIU_PROFILE
    delete process.env.XDG_DATA_HOME
    delete process.env.XDG_CONFIG_HOME

    expect(userDataPath()).toBe(path.join(os.homedir(), '.local', 'share', 'ai-usage'))
    expect(configBasePath('/home/test', 'linux')).toBe(path.join('/home/test', '.config'))
    expect(defaultRoots().copilot).toBe(path.join(os.homedir(), '.config', 'Code', 'User', 'globalStorage', 'github.copilot-chat'))
    expect(defaultRoots().cursor).toBe(path.join(os.homedir(), '.config', 'Cursor'))
    expect(copilotRoot({ paths: {} } as Settings)).toBe(path.join(os.homedir(), '.config', 'Code', 'User', 'globalStorage', 'github.copilot-chat'))
    expect(cursorStateDb({ paths: {} })).toBe(path.join(os.homedir(), '.config', 'Cursor', 'User', 'globalStorage', 'state.vscdb'))

    process.env.XDG_DATA_HOME = 'relative/data'
    process.env.XDG_CONFIG_HOME = 'relative/config'
    expect(userDataPath()).toBe(path.join(os.homedir(), '.local', 'share', 'ai-usage'))
    expect(configBasePath('/home/test', 'linux')).toBe(path.join('/home/test', '.config'))

    const xdgData = path.resolve('/tmp/aiu-xdg-data')
    const xdgConfig = path.resolve('/tmp/aiu-xdg-config')
    process.env.XDG_DATA_HOME = xdgData
    process.env.XDG_CONFIG_HOME = xdgConfig
    expect(userDataPath()).toBe(path.join(xdgData, 'ai-usage'))
    expect(defaultRoots().opencode).toBe(path.join(xdgData, 'opencode'))
    expect(configBasePath('/home/test', 'linux')).toBe(xdgConfig)
    expect(stateDbPath()).toBe(path.join(xdgConfig, 'Antigravity IDE', 'User', 'globalStorage', 'state.vscdb'))
  })

  it('includes standard Linux Antigravity binary candidates', () => {
    setPlatform('linux')
    const candidates = antigravityBinaryCandidates()
    expect(candidates).toContain('/snap/antigravity/current/opt/antigravity/resources/bin/language_server')
    expect(candidates).toContain('/usr/share/antigravity/resources/bin/language_server')
    expect(candidates).toContain(path.join(os.homedir(), '.local', 'bin', 'agy'))
  })
})

describe('Linux surfaces, sync and launcher', () => {
  it('detects Linux editor, CLI and desktop surfaces under a fake home', () => {
    setPlatform('linux')
    const home = tmp('aiu-linux-surfaces-')
    fs.mkdirSync(path.join(home, '.config', 'Code', 'User', 'globalStorage', 'github.copilot-chat'), { recursive: true })
    fs.mkdirSync(path.join(home, '.gemini', 'antigravity-cli'), { recursive: true })
    fs.mkdirSync(path.join(home, '.local', 'bin'), { recursive: true })
    fs.writeFileSync(path.join(home, '.local', 'bin', 'agy'), '')

    const copilot = detectSurfaces('copilot', home)
    expect(copilot.find(s => s.kind === 'editor')?.detected).toBe(true)
    expect(copilot.find(s => s.kind === 'cli')?.detected).toBe(false)

    const agy = detectSurfaces('antigravity', home)
    expect(agy.find(s => s.kind === 'cli')?.detected).toBe(true)
  })

  it('uses ~/.config/Claude for Claude Desktop config on Linux', async () => {
    setPlatform('linux')
    const home = tmp('aiu-linux-sync-')
    const store = new ManagerStore(path.join(home, '.agents'), path.join(home, 'data'))
    await store.load()
    const engine = new SyncEngine(store, home)
    const agents = await engine.agents()
    expect(agents.find(a => a.id === 'claude-desktop')?.configPath).toBe(
      path.join(home, '.config', 'Claude', 'claude_desktop_config.json')
    )
  })

  it('hands off terminal launches on Linux via a 0700 .sh script and --credential-ref', async () => {
    setPlatform('linux')
    const home = tmp('aiu-linux-launch-')
    process.env.AIU_HOST_EXE = '/usr/bin/ai-usage'
    const store = new ManagerStore(path.join(home, '.agents'), path.join(home, 'data'))
    await store.load()
    let launchedScript = ''
    const native = async (method: string, value: string): Promise<string> => {
      if (method === 'launch-terminal') launchedScript = value
      return value
    }
    const vault = new Vault(path.join(store.data, 'vault.json'), native)
    await vault.load()
    await vault.set('endpoint-key', 'secret-token')
    store.config.endpoints.push({
      id: 'ep', name: 'Test', provider: 'anthropic', protocol: 'anthropic',
      baseUrl: 'https://api.example.com', credentialKind: 'api-key', secretRef: 'endpoint-key', models: ['claude-sonnet-4-6']
    })
    store.config.profiles.push({
      id: 'p1', name: 'Claude Profile', agentId: 'claude', endpointId: 'ep', model: 'claude-sonnet-4-6',
      mcpNames: [], disabledSkills: [], instructions: false
    })
    const launcher = new AgentLauncher(store, vault, { start: async () => undefined } as any, native, home)
    const res = await launcher.launch({ profileId: 'p1' })
    expect(res).toEqual({ pid: 0 })
    expect(launchedScript.endsWith('.sh')).toBe(true)
    const stat = await fsp.stat(launchedScript)
    if (originalPlatform.value !== 'win32') expect(stat.mode & 0o777).toBe(0o700)
    const text = await fsp.readFile(launchedScript, 'utf8')
    expect(text).toContain('--credential-ref=endpoint-key')
    expect(text).not.toContain('secret-token')
    expect(text).toContain("exec 'claude' '--model' 'claude-sonnet-4-6'")
  })

  it('syncs over a 0-byte Antigravity mcp_config.json while rejecting malformed JSON', async () => {
    setPlatform('linux')
    const home = tmp('aiu-empty-agy-')
    const store = new ManagerStore(path.join(home, '.agents'), path.join(home, 'data'))
    await store.load()
    await atomicWrite(path.join(store.pool, 'mcp.json'), JSON.stringify({ mcpServers: { docs: { type: 'http', url: 'https://docs.example.com/mcp' } } }))
    await atomicWrite(path.join(store.pool, 'manager-runtime.json'), JSON.stringify({ node: '/usr/bin/aiu-node', cli: '/usr/lib/AI Usage/backend/manager.mjs', relay: '/usr/bin/aiu-mcp' }))
    const agyConfig = path.join(home, '.gemini', 'config', 'mcp_config.json')
    await fsp.mkdir(path.dirname(agyConfig), { recursive: true })
    await fsp.writeFile(agyConfig, '')

    const engine = new SyncEngine(store, home)
    const preview = await engine.preview()
    expect(preview.warnings.some(w => w.includes('cannot parse'))).toBe(false)
    await engine.apply(preview.id)
    const written = JSON.parse(await fsp.readFile(agyConfig, 'utf8'))
    expect(written.mcpServers.docs.serverUrl).toBe('https://docs.example.com/mcp')

    await fsp.writeFile(agyConfig, '{broken')
    const bad = await engine.preview()
    expect(bad.warnings.some(w => w.includes('cannot parse') && w.includes('mcp_config.json'))).toBe(true)
  })

  it('reads Antigravity daemon hub metadata for the matching PID', async () => {
    const dir = tmp('aiu-agy-daemon-')
    await fsp.writeFile(path.join(dir, 'hub_11111.json'), JSON.stringify({ pid: 100, httpPort: 11111, csrfToken: 'stale' }))
    await fsp.writeFile(path.join(dir, 'hub_42937.json'), JSON.stringify({ pid: 22758, httpPort: 42937, csrfToken: 'live-csrf' }))
    expect(await readDaemonHub(22758, dir)).toEqual({ port: 42937, csrf: 'live-csrf' })
    expect(await readDaemonHub(99999, dir)).toBeUndefined()
  })
})
