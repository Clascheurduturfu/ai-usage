import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync as Database } from 'node:sqlite'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  antigravityBinaryCandidates,
  carryOverBuckets,
  extractAntigravityRefreshToken,
  geminiWindowsFromHosts,
  findAntigravityClientSecret,
  geminiBucketsFromModels,
  parseUnifiedOauthToken,
  resetClientSecretCache
} from '../src/main/antigravity-quota'
import { discoverDaemonHubs } from '../src/main/antigravity-rpc'
import { fetchOpenRouterQuota, findOpenRouterKey, verifyOpenRouterKey } from '../src/main/openrouter-quota'
import { claudeCli, fetchClaudeQuota, renewClaudeSignIn, resetClaudeRenewal } from '../src/main/claude-quota'
import { buildSyncSnapshot } from '../src/main/quota'
import { readMistralWhoamiCache } from '../src/main/providers/mistral'

const tmpDirs: string[] = []

function tmp(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'aiu-quota-'))
  tmpDirs.push(d)
  return d
}

afterEach(() => {
  for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true })
  tmpDirs.length = 0
  resetClientSecretCache()
})

// --- helpers to build the nested protobuf blob the IDE stores ---

function pbString(field: number, value: string): Buffer {
  const body = Buffer.from(value, 'utf8')
  const head = Buffer.from([field << 3 | 2, body.length])
  return Buffer.concat([head, body])
}

function pbMessage(field: number, body: Buffer): Buffer {
  const head = Buffer.from([field << 3 | 2, body.length])
  return Buffer.concat([head, body])
}

/** Replicates the storage shape: base64(pb{ f1: {1: key, 2: json}, f1: {1: key, 2: pb{1: base64(pb{1: access, 2: "Bearer", 3: refresh})}} }) */
function buildOauthBlob(refreshToken: string): string {
  const inner = Buffer.concat([pbString(1, 'ya29.fake-access-token'), pbString(2, 'Bearer'), pbString(3, refreshToken)])
  const wrapped = pbString(1, inner.toString('base64'))
  const top = Buffer.concat([
    pbMessage(1, Buffer.concat([pbString(1, 'authStateWithContextSentinelKey'), pbMessage(2, Buffer.from('{"state":"loggedIn"}', 'utf8'))])),
    pbMessage(1, Buffer.concat([pbString(1, 'oauthTokenInfoSentinelKey'), pbMessage(2, wrapped)]))
  ])
  return top.toString('base64')
}

function seedStateDb(dir: string, blob: string): string {
  const dbPath = path.join(dir, 'state.vscdb')
  const db = new Database(dbPath)
  db.exec('CREATE TABLE ItemTable (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB)')
  db.prepare('INSERT INTO ItemTable (key, value) VALUES (?, ?)').run('antigravityUnifiedStateSync.oauthToken', blob)
  db.close()
  return dbPath
}

describe('Antigravity credential extraction', () => {
  it('extracts the refresh token from a state.vscdb blob', () => {
    const dir = tmp()
    const dbPath = seedStateDb(dir, buildOauthBlob('1//03fake-refresh-token-abc'))
    expect(extractAntigravityRefreshToken(dbPath)).toBe('1//03fake-refresh-token-abc')
  })

  it('returns null when the key is missing or the blob is garbage', () => {
    const dir = tmp()
    const dbPath = path.join(dir, 'state.vscdb')
    const db = new Database(dbPath)
    db.exec('CREATE TABLE ItemTable (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB)')
    db.prepare('INSERT INTO ItemTable (key, value) VALUES (?, ?)').run('other.key', 'notbase64!')
    db.close()
    expect(extractAntigravityRefreshToken(dbPath)).toBeNull()
    expect(extractAntigravityRefreshToken(path.join(dir, 'missing.db'))).toBeNull()
  })

  it('finds a GOCSPX client secret embedded in a fake binary and caches it', () => {
    const dir = tmp()
    const binPath = path.join(dir, 'agy.exe')
    fs.writeFileSync(binPath, Buffer.concat([Buffer.alloc(64, 0x41), Buffer.from('GOCSPX-fakeSecret1234567890abcdefgh'), Buffer.alloc(32)]))
    const secret = findAntigravityClientSecret(binPath)
    expect(secret).toBe('GOCSPX-fakeSecret1234567890abcdefgh')
    // cached: removing the file still returns the secret
    fs.rmSync(binPath)
    expect(findAntigravityClientSecret(binPath)).toBe('GOCSPX-fakeSecret1234567890abcdefgh')
  })

  it('returns null when no binary/secret exists', () => {
    expect(findAntigravityClientSecret(path.join(tmp(), 'nope.exe'))).toBeNull()
  })
})

describe('OpenRouter key discovery (ZCode config)', () => {
  it('reads ZCode 2 provider_config.json, preferring the OpenRouter provider', () => {
    const dir = tmp()
    fs.writeFileSync(path.join(dir, 'provider_config.json'), JSON.stringify({ schemaVersion: 1, config: { providerConfigRules: { providerRules: [
      { providerId: 'opencode-zen-chat', providerName: 'OpenCode Zen', config: { access: { type: 'api-key', apiKey: 'oc_sk_other' } } },
      { providerId: 'proxy', providerName: 'Proxy', config: { access: { type: 'api-key', apiKey: 'sk-or-v1-proxy' } } },
      { providerId: 'openrouter', templateId: 'openrouter', providerName: 'OpenRouter', config: { access: { type: 'api-key', apiKey: 'sk-or-v1-main' } } }
    ] } } }))
    const found = findOpenRouterKey(dir)
    expect(found?.key).toBe('sk-or-v1-main'); expect(found?.at).toBe('provider_config.json · OpenRouter')
  })

  it('still reads the older config.json', () => {
    const dir = tmp()
    fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ provider: { 'some-uuid': { provider: 'zai', options: { apiKey: 'other-key' } }, 'or-uuid': { provider: 'openrouter', options: { apiKey: 'sk-or-v1-abc123' } } } }))
    const found = findOpenRouterKey(dir)
    expect(found?.key).toBe('sk-or-v1-abc123'); expect(found?.at).toBe('config.json · or-uuid')
  })

  it('returns null for missing or keyless configs', () => {
    expect(findOpenRouterKey(path.join(tmp(), 'missing'))).toBeNull()
    const dir = tmp()
    fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ provider: { a: { options: { apiKey: 'nope' } } } }))
    expect(findOpenRouterKey(dir)).toBeNull()
  })
})

describe('OpenRouter spend', () => {
  afterEach(() => vi.unstubAllGlobals())
  it('uses the key saved in AI Usage, and keeps spend when only the credit balance fails', async () => {
    const seen: string[] = []
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: { headers: Record<string, string> }) => {
      seen.push(init.headers.Authorization)
      if (url.endsWith('/credits')) return new Response('{}', { status: 403 })
      return new Response(JSON.stringify({ data: { usage_monthly: 4, byok_usage_monthly: 12.5, byok_usage_daily: 1, limit: null, is_free_tier: false } }))
    }))
    const or = await fetchOpenRouterQuota(async () => 'sk-or-v1-saved')
    expect(seen.every(h => h === 'Bearer sk-or-v1-saved')).toBe(true)
    expect(or.keySource).toBe('ai-usage'); expect(or.error).toBeUndefined(); expect(or.byokUsageMonthly).toBe(12.5); expect(or.totalCredits).toBeNull()
  })
  it('explains a refused key instead of a bare status', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 401 })))
    const or = await fetchOpenRouterQuota(async () => 'sk-or-v1-revoked')
    expect(or.error).toMatch(/refused the key \(HTTP 401\).*Settings → OpenRouter/)
    await expect(verifyOpenRouterKey('sk-or-v1-revoked')).rejects.toThrow(/refused the key/)
    await expect(verifyOpenRouterKey('not-a-key')).rejects.toThrow(/start with “sk-or-”/)
  })
})

describe('Claude Code sign-in renewal', () => {
  afterEach(() => { vi.unstubAllGlobals(); resetClaudeRenewal() })
  const usage = (): Response => new Response(JSON.stringify({ five_hour: { utilization: 20, resets_at: '2026-11-21T20:00:00Z' } }))
  it('lets Claude Code renew an expired sign-in, then reads the limits', async () => {
    let token = { accessToken: 'old', expiresAt: Date.now() - 60_000, subscriptionType: 'pro' }
    const renew = vi.fn(async () => { token = { accessToken: 'new', expiresAt: Date.now() + 8 * 3_600_000, subscriptionType: 'pro' }; return undefined })
    const fetchMock = vi.fn(async (_url: string, init: { headers: Record<string, string> }) => init.headers.Authorization === 'Bearer new' ? usage() : new Response('', { status: 401 }))
    vi.stubGlobal('fetch', fetchMock)
    const result = await fetchClaudeQuota({ read: async () => token, renew })
    expect(renew).toHaveBeenCalledOnce(); expect(result.error).toBeUndefined(); expect(result.windows[0].usedPercent).toBe(20)
  })
  it('says what to do when the renewal does not help', async () => {
    const token = { accessToken: 'old', expiresAt: Date.now() - 60_000 }
    vi.stubGlobal('fetch', vi.fn(async () => usage()))
    const result = await fetchClaudeQuota({ read: async () => token, renew: async () => 'Claude Code is signed out on this device' })
    expect(result.error).toMatch(/could not have it renewed: Claude Code is signed out.*Run `claude` once/)
  })
  it('runs `claude auth status`, reports a signed-out CLI and waits 10 minutes before trying again', async () => {
    const run = vi.fn(async () => ({ stdout: JSON.stringify({ loggedIn: false }), stderr: '' })) as any
    expect(await renewClaudeSignIn(run, '/bin/claude')).toBe('Claude Code is signed out on this device')
    expect(run.mock.calls[0][1]).toEqual(['auth', 'status', '--json'])
    expect(await renewClaudeSignIn(run, '/bin/claude')).toBe('Claude Code is signed out on this device'); expect(run).toHaveBeenCalledOnce()
  })
  it('on macOS and Linux, starts Claude Code in a hidden terminal when `auth status` left the sign-in expired', async () => {
    const run = vi.fn(async () => ({ stdout: JSON.stringify({ loggedIn: true }), stderr: '' })) as any
    const stale = async () => ({ accessToken: 'old', expiresAt: Date.now() - 60_000 })
    const start = vi.fn(async () => true)
    expect(await renewClaudeSignIn(run, '/bin/claude', stale, 'darwin', start)).toBeUndefined()
    expect(start).toHaveBeenCalledWith('/bin/claude', stale)
    resetClaudeRenewal()
    expect(await renewClaudeSignIn(run, '/bin/claude', stale, 'linux', start)).toBeUndefined()
    expect(start).toHaveBeenCalledTimes(2)
    resetClaudeRenewal()
    expect(await renewClaudeSignIn(run, '/bin/claude', stale, 'darwin', async () => false)).toMatch(/did not renew/)
    resetClaudeRenewal()
    const never = vi.fn(async () => true)
    await renewClaudeSignIn(run, '/bin/claude', stale, 'win32', never); expect(never).not.toHaveBeenCalled()
  })
  it('finds the Claude Code copy bundled in Claude Desktop when the CLI is not installed', () => {
    const home = tmp(), winBuild = path.join(home, 'AppData/Roaming/Claude/claude-code/2.1.330/abc')
    fs.mkdirSync(winBuild, { recursive: true }); fs.writeFileSync(path.join(winBuild, 'claude.exe'), '')
    const linuxBuild = path.join(home, '.config/Claude/claude-code/2.1.330/abc')
    fs.mkdirSync(linuxBuild, { recursive: true }); fs.writeFileSync(path.join(linuxBuild, 'claude'), '')
    const saved = process.env.PATH; process.env.PATH = ''
    try {
      expect(claudeCli(home, 'win32')).toBe(path.join(winBuild, 'claude.exe'))
      expect(claudeCli(home, 'linux')).toBe(path.join(linuxBuild, 'claude'))
    } finally { process.env.PATH = saved }
  })
})

describe('Mistral whoami cache parsing', () => {
  it('picks the most recently stored plan', () => {
    const dir = tmp()
    fs.writeFileSync(
      path.join(dir, 'whoami_cache.json'),
      JSON.stringify({
        oldhash: { stored_at_timestamp: 1000, payload: { plan_type: 'api', plan_name: 'PAYG' } },
        newhash: { stored_at_timestamp: 2000, payload: { plan_type: 'chat', plan_name: 'INDIVIDUAL' } }
      })
    )
    const cached = readMistralWhoamiCache(dir)
    expect(cached).toMatchObject({ planType: 'chat', planName: 'INDIVIDUAL', storedAt: 2_000_000 })
  })

  it('returns null for a missing or broken cache', () => {
    const dir = tmp()
    expect(readMistralWhoamiCache(dir)).toBeNull()
    fs.writeFileSync(path.join(dir, 'whoami_cache.json'), 'not json')
    expect(readMistralWhoamiCache(dir)).toBeNull()
  })
})

describe('Android sync snapshot builder', () => {
  it('builds the frozen contract from a quota snapshot', () => {
    const snapshot = buildSyncSnapshot(
      {
        chatgpt: {
          availableCredits: 0,
          totalEarnedCredits: 0,
          immediateResetEligible: false,
          planType: 'plus',
          email: 'user@example.com',
          primaryWindow: { usedPercent: 7, windowSeconds: 18000, resetAt: 1790519003000 },
          secondaryWindow: { usedPercent: 42, windowSeconds: 604800, resetAt: 1791049505000 },
          fetchedAt: 1
        },
        mistral: null,
        antigravity: {
          plan: 'Google AI Pro',
          availablePromptCredits: null,
          monthlyPromptCredits: null,
          fetchedAt: 1,
          buckets: [
            { id: 'gemini-weekly', group: 'Gemini Models', label: 'Weekly Limit Remaining', window: 'weekly', remainingFraction: 0.42, resetTime: 1791049505000, description: null },
            { id: '3p-weekly', group: 'Claude and GPT models', label: 'Weekly Limit Remaining', window: 'weekly', remainingFraction: 0.93, resetTime: 1790519003000, description: null }
          ]
        },
        openrouter: {
          usageDaily: 21,
          usageWeekly: 30,
          usageMonthly: 73.1,
          byokUsageDaily: 21,
          byokUsageMonthly: 73.1,
          totalCredits: 0,
          totalUsage: 0.06,
          limit: null,
          isFreeTier: true,
          fetchedAt: 1
        }
      },
      '1.2.0'
    )
    expect(snapshot['v']).toBe(1)
    const cards = snapshot['cards'] as Array<Record<string, unknown>>
    expect(cards).toHaveLength(3)

    const chatgpt = cards.find((c) => c['id'] === 'chatgpt')
    expect(chatgpt).toMatchObject({ plan: 'plus', email: 'user@example.com' })
    const windows = chatgpt!['windows'] as Array<Record<string, unknown>>
    expect(windows[0]).toMatchObject({ id: 'weekly', leftPct: 58 }) // 100 - 42 used
    expect(windows[1]).toMatchObject({ id: '5h', leftPct: 93 })

    const agy = cards.find((c) => c['id'] === 'antigravity')!
    const groups = agy['groups'] as Array<Record<string, unknown>>
    expect(groups).toHaveLength(2)
    expect((groups[1]['windows'] as Array<Record<string, unknown>>)[0]).toMatchObject({ leftPct: 93 })

    const or = cards.find((c) => c['id'] === 'openrouter')!
    expect(or).toMatchObject({ byokMonthUsd: 73.1, byokTodayUsd: 21 })
  })

  it('omits missing cards', () => {
    const snapshot = buildSyncSnapshot({ chatgpt: null, mistral: null, antigravity: null, openrouter: null }, '1.2.0')
    expect(snapshot['cards']).toEqual([])
  })
})

describe('Gemini limits while Antigravity is closed', () => {
  const now = Date.parse('2026-11-17T14:15:00Z')
  // Live shapes from 2026-11-17: one host answers with the weekly window, the other with the 5-hour one.
  const weekly = [{ modelId: 'claude-opus-5-5-high', remainingFraction: 0.89, resetTime: '2026-11-17T14:31:27Z' }, { modelId: 'gemini-3.8-flash-tiered', resetTime: '2026-11-21T09:35:25Z' }, { modelId: 'gemini-4-hydrogen-sonar', resetTime: '2026-11-21T09:35:25Z' }, { modelId: 'tab_flash_lite_preview', remainingFraction: 1 }]
  const fiveHour = [{ modelId: 'gemini-3.8-flash-tiered', remainingFraction: 1, resetTime: '2026-11-17T19:15:03Z' }, { modelId: 'gemini-2.5-pro', remainingFraction: 1, resetTime: '2026-11-17T19:15:03Z' }]

  it('reads the weekly and 5-hour Gemini windows from per-model quotas, whichever host answers', () => {
    for (const hosts of [[weekly, fiveHour], [fiveHour, weekly]]) {
      expect(geminiWindowsFromHosts(hosts, now).map(b => [b.id, b.window, b.remainingFraction, b.resetTime])).toEqual([
        ['gemini-weekly', 'weekly', 0, Date.parse('2026-11-21T09:35:25Z')],
        ['gemini-5h', '5h', 1, Date.parse('2026-11-17T19:15:03Z')]
      ])
    }
  })

  it('places a lone answer by how soon it resets and never mislabels duplicate 5-hour resets as weekly', () => {
    expect(geminiWindowsFromHosts([fiveHour], now).map(b => b.window)).toEqual(['5h'])
    expect(geminiWindowsFromHosts([weekly], now).map(b => b.window)).toEqual(['weekly'])
    // Both hosts returning ~5h resets must collapse to a single 5h window (not fabricate a weekly one).
    const fiveHourB = [{ modelId: 'gemini-4-neon', remainingFraction: 0.5, resetTime: '2026-11-17T19:12:00Z' }]
    expect(geminiWindowsFromHosts([fiveHour, fiveHourB], now).map(b => [b.window, b.remainingFraction])).toEqual([['5h', 0.5]])
    expect(geminiWindowsFromHosts([[{ modelId: 'claude-opus-5-5-high', remainingFraction: 1, resetTime: '2026-11-17T19:00:00Z' }]], now)).toEqual([])
  })

  it('keeps the last value of a limit only Antigravity reports, with when it was seen, until it resets', () => {
    const only = { id: 'client-only-weekly', group: 'Client-only limit', label: 'Client-only Weekly Limit', window: 'weekly', remainingFraction: 0.33, resetTime: Date.parse('2026-11-21T13:13:28Z'), description: null }
    const local = { plan: 'Google AI Pro', availablePromptCredits: null, monthlyPromptCredits: null, source: 'antigravity' as const, fetchedAt: now - 3 * 3_600_000, buckets: [{ ...only, id: 'gemini-weekly', group: 'Gemini Models', label: 'Weekly Limit Remaining', remainingFraction: 0.5 }, only] }
    const closed = { plan: 'Google AI Pro', availablePromptCredits: null, monthlyPromptCredits: null, source: 'google' as const, fetchedAt: now, buckets: geminiWindowsFromHosts([weekly, fiveHour], now) }
    const merged = carryOverBuckets(local, closed, now)
    expect(merged.buckets.map(b => b.id)).toEqual(['gemini-weekly', 'gemini-5h', 'client-only-weekly'])
    expect(merged.buckets.find(b => b.id === 'gemini-weekly')!.remainingFraction).toBe(0) // live, not the old 50%
    expect(merged.buckets.at(-1)!.observedAt).toBe(now - 3 * 3_600_000)
    // A second closed refresh keeps the original sighting time; after the reset the value is dropped.
    expect(carryOverBuckets(merged, closed, now + 3_600_000).buckets.at(-1)!.observedAt).toBe(now - 3 * 3_600_000)
    expect(carryOverBuckets(merged, closed, Date.parse('2026-11-21T14:00:00Z')).buckets.map(b => b.id)).not.toContain('client-only-weekly')
    // Once Antigravity reports again, its own reading replaces everything.
    expect(carryOverBuckets(merged, local, now)).toBe(local)
  })

  it('drops the retired Gemini 4 Argon limit, live or remembered', () => {
    const argon = { id: 'gemini-argon-wtu-weekly', group: 'Gemini 4 Argon', label: 'Gemini 4 Argon Weekly Limit', window: 'weekly', remainingFraction: 0.33, resetTime: now + 86_400_000, description: null, observedAt: now - 3_600_000 }
    const closed = { plan: 'Google AI Pro', availablePromptCredits: null, monthlyPromptCredits: null, source: 'google' as const, fetchedAt: now, buckets: geminiWindowsFromHosts([weekly, fiveHour], now) }
    expect(carryOverBuckets({ ...closed, buckets: [...closed.buckets, argon] }, closed, now).buckets.map(b => b.id)).toEqual(['gemini-weekly', 'gemini-5h'])
    const open = { ...closed, source: 'antigravity' as const, buckets: [...closed.buckets, argon] }
    expect(carryOverBuckets(null, open, now).buckets.map(b => b.id)).toEqual(['gemini-weekly', 'gemini-5h'])
  })
})

describe('geminiBucketsFromModels', () => {
  it('reads an exhausted model (proto3 omits remainingFraction 0) as 0%, not as missing', () => {
    // Live response shape, 2026-11-16: Gemini entries carry only a resetTime.
    const buckets = geminiBucketsFromModels([
      { id: 'claude-opus-5-5-high', remainingFraction: 0.95, resetTime: '2026-11-16T22:43:08Z' },
      { id: 'gemini-2.5-pro', label: 'Gemini 2.5 Pro', resetTime: '2026-11-21T09:35:25Z' },
      { id: 'gemini-3-flash', label: 'Gemini 3 Flash', resetTime: '2026-11-21T09:35:25Z' },
      { id: 'tab_flash_lite_preview', remainingFraction: 1 },
      { id: 'gemini-unknown' }
    ])
    expect(buckets).toEqual([expect.objectContaining({ id: 'gemini', remainingFraction: 0, resetTime: Date.parse('2026-11-21T09:35:25Z') })])
  })

  it('combines matching Pro and Flash quotas and ignores non-Gemini models', () => {
    const buckets = geminiBucketsFromModels([
      { id: 'claude-sonnet-4-6', remainingFraction: 0.2 },
      { id: 'gemini-3.1-pro-high', remainingFraction: 0.4, resetTime: '2026-11-15T22:50:00Z' },
      { id: 'gemini-3-flash', remainingFraction: 0.4, resetTime: '2026-11-15T22:50:00Z' }
    ])
    expect(buckets).toHaveLength(1)
    expect(buckets[0]).toMatchObject({ id: 'gemini', label: 'Gemini models', remainingFraction: 0.4 })
  })

  it('splits Gemini Pro and Flash when quotas differ, including RPC enum models with labels', () => {
    const buckets = geminiBucketsFromModels([
      { id: 'MODEL_PLACEHOLDER_M37', label: 'Gemini 3.1 Pro (High)', remainingFraction: 0.25, resetTime: '2026-11-15T23:00:00Z' },
      { id: 'MODEL_PLACEHOLDER_M18', label: 'Gemini 3 Flash', remainingFraction: 0.85, resetTime: '2026-11-15T22:30:00Z' }
    ])
    expect(buckets.map((b) => [b.id, b.remainingFraction])).toEqual([
      ['gemini-pro', 0.25],
      ['gemini-flash', 0.85]
    ])
  })

  it('includes installed Antigravity language_server binary candidates', () => {
    expect(antigravityBinaryCandidates().some((p) => p.includes('language_server'))).toBe(true)
  })

  it('parses Antigravity unified OAuth token JSON with trailing NUL bytes', () => {
    expect(parseUnifiedOauthToken('{"token":{"access_token":"ya29.abc","refresh_token":"1//def","expiry":"2026-12-18T20:00:00Z"}}\0\0')).toEqual({
      access_token: 'ya29.abc',
      refresh_token: '1//def',
      expiry: '2026-12-18T20:00:00Z'
    })
    expect(parseUnifiedOauthToken('')).toBeNull()
  })

  it('discovers the newest live Antigravity daemon hub and skips dead PIDs', async () => {
    const dir = tmp()
    const oldFile = path.join(dir, 'hub_50001.json')
    const deadFile = path.join(dir, 'hub_50002.json')
    const liveFile = path.join(dir, 'hub_50003.json')
    fs.writeFileSync(oldFile, JSON.stringify({ pid: 1001, httpPort: 50001, csrfToken: 'old-csrf' }))
    fs.writeFileSync(deadFile, JSON.stringify({ pid: 9999, httpPort: 50002, csrfToken: 'dead-csrf' }))
    fs.writeFileSync(liveFile, JSON.stringify({ pid: 2002, httpPort: 50003, csrfToken: 'live-csrf' }))
    const baseTime = Date.now() / 1000
    fs.utimesSync(oldFile, baseTime - 30, baseTime - 30)
    fs.utimesSync(liveFile, baseTime - 10, baseTime - 10)
    fs.utimesSync(deadFile, baseTime - 1, baseTime - 1)

    const probed: Array<[string, number[]]> = []
    const found = await discoverDaemonHubs(
      dir,
      pid => pid === 1001 || pid === 2002,
      async (csrf, ports) => {
        probed.push([csrf, ports])
        return { port: ports[0], csrf, checkedAt: Date.now() }
      }
    )
    expect(probed).toEqual([['live-csrf', [50003]]])
    expect(found).toMatchObject({ port: 50003, csrf: 'live-csrf' })
  })
})
