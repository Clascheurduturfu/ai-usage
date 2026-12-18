import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { NativeTransport } from '../src/main/manager/native-supervisor'
import { LocalRuntime } from '../src/main/manager/local-runtime'
import { ManagerStore, atomicWrite } from '../src/main/manager/storage'
import { SyncEngine } from '../src/main/manager/sync'

const tempDirs: string[] = []
afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

describe('broker stability and ledger hygiene', () => {
  it('swallows ECONNRESET from supervisor.control("release") during NativeTransport.close()', async () => {
    const econnreset = Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' })
    const fakeSupervisor = {
      alive: () => true,
      control: vi.fn().mockRejectedValue(econnreset)
    } as any
    const transport = new NativeTransport(fakeSupervisor, 'demo', { command: 'node', args: [] }, 'stateless')
    transport.pid = 12345
    const destroy = vi.fn()
    const closeLines = vi.fn()
    ;(transport as any).socket = { destroyed: false, destroy }
    ;(transport as any).lines = { close: closeLines }

    const unhandled: unknown[] = []
    const onUnhandled = (err: unknown): void => { unhandled.push(err) }
    process.on('unhandledRejection', onUnhandled)
    try {
      await expect(transport.close()).resolves.toBeUndefined()
      await new Promise(r => setTimeout(r, 20))
      expect(fakeSupervisor.control).toHaveBeenCalledWith('release', undefined, { id: transport.id })
      expect(closeLines).toHaveBeenCalled()
      expect(destroy).toHaveBeenCalled()
      expect(unhandled).toHaveLength(0)
    } finally {
      process.off('unhandledRejection', onUnhandled)
    }
  })

  it('releases LocalSession channels via Promise.allSettled without propagating teardown ECONNRESET', async () => {
    const econnreset = Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' })
    const fakeSupervisor = {
      alive: () => false,
      control: vi.fn().mockResolvedValue(undefined),
      refresh: vi.fn().mockResolvedValue(undefined),
      status: { workers: [], paused: [] }
    } as any
    const runtime = new LocalRuntime(fakeSupervisor, () => undefined)
    const session = runtime.session('demo', { command: 'node', args: [] }, () => undefined)
    session.worker = { close: vi.fn().mockRejectedValue(econnreset), transport: { id: 'w1' } } as any
    session.control = { close: vi.fn().mockRejectedValue(econnreset) } as any

    const unhandled: unknown[] = []
    const onUnhandled = (err: unknown): void => { unhandled.push(err) }
    process.on('unhandledRejection', onUnhandled)
    try {
      await expect(session.close()).resolves.toBeUndefined()
      await new Promise(r => setTimeout(r, 20))
      expect(session.worker).toBeUndefined()
      expect(session.control).toBeUndefined()
      expect(runtime.sessions.size).toBe(0)
      expect(unhandled).toHaveLength(0)
    } finally {
      process.off('unhandledRejection', onUnhandled)
    }
  })

  it('does not store binary skill assets in sync-ledger baselines and prunes legacy skill baselines', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'aiu-ledger-'))
    tempDirs.push(home)
    const appData = path.join(home, 'data')
    const store = new ManagerStore(path.join(home, '.agents'), appData)
    await store.load()

    await atomicWrite(path.join(home, '.claude.json'), JSON.stringify({ mcpServers: {} }))
    await fs.mkdir(path.join(home, '.claude', 'skills'), { recursive: true })

    // Create a skill containing both SKILL.md and a binary asset.
    const skillDir = path.join(store.pool, 'skills', 'demo-audio')
    await fs.mkdir(skillDir, { recursive: true })
    await fs.writeFile(path.join(skillDir, 'SKILL.md'), '---\nname: demo-audio\ndescription: demo\n---\nBody\n', 'utf8')
    const binaryPayload = Buffer.alloc(64 * 1024, 0xab)
    await fs.writeFile(path.join(skillDir, 'clip.mp3'), binaryPayload)

    // Pre-seed a bloated legacy sync-ledger.json with a huge skill baseline entry.
    const legacySkillBaselineKey = path.join(home, '.claude', 'skills', 'demo-audio', 'clip.mp3')
    await atomicWrite(
      path.join(appData, 'sync-ledger.json'),
      JSON.stringify({
        hashes: {},
        names: [],
        baselines: {
          [legacySkillBaselineKey]: binaryPayload.toString('base64')
        }
      })
    )

    const engine = new SyncEngine(store, home)
    const preview = await engine.preview()
    await engine.apply(preview.id)

    const ledgerRaw = await fs.readFile(path.join(appData, 'sync-ledger.json'), 'utf8')
    const ledger = JSON.parse(ledgerRaw) as { hashes: Record<string, string>; baselines?: Record<string, string> }

    // Binary file hash is still tracked in hashes for change detection,
    // while baselines contains zero .claude/skills or binary base64 payloads.
    const hashKeys = Object.keys(ledger.hashes)
    expect(hashKeys.some(k => k.replace(/\\/g, '/').endsWith('/.claude/skills/demo-audio/clip.mp3'))).toBe(true)
    const baselineKeys = Object.keys(ledger.baselines ?? {})
    expect(baselineKeys.some(k => k.replace(/\\/g, '/').includes('/.claude/skills/'))).toBe(false)
    expect(Buffer.byteLength(ledgerRaw, 'utf8')).toBeLessThan(8 * 1024)
  })
})
