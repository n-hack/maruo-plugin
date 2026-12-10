import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { retryNetwork, loginFailureMessage, fetchWithRetry } from './network'
import { judgeRunPermission, judgeGetResponse, RUN, OK } from './memory-mcp/memory-contract.mjs'
import { onStartup } from './memory-mcp/boot.mjs'

// 実サーバーを起動せず対象関数だけを抽出し、通信とファイル操作を差し替える。
const source = readFileSync(new URL('./server.ts', import.meta.url), 'utf8')
const transpiler = new Bun.Transpiler({ loader: 'ts' })
function extracted(name: string) {
  const asyncStart = source.indexOf(`async function ${name}(`)
  const start = asyncStart >= 0 ? asyncStart : source.indexOf(`function ${name}(`)
  if (start < 0) throw new Error(`対象関数がありません: ${name}`)
  const end = source.indexOf('\n}', start)
  if (end < 0) throw new Error(`対象関数の終わりがありません: ${name}`)
  return transpiler.transformSync(source.slice(start, end + 2))
}
function build(deps: Record<string, unknown>, body: string) {
  return new Function(...Object.keys(deps), body)(...Object.values(deps))
}
const quietProcess = { platform: 'test', env: {}, cwd: () => '/workspace', stderr: { write: () => {} } }

describe('HTTP呼び出し口のDNS失敗', () => {
  for (const failures of [1, 3]) test(`DNS失敗 ${failures} 回`, async () => {
    const original = globalThis.fetch
    let calls = 0
    globalThis.fetch = (async () => {
      if (++calls <= failures) throw Object.assign(new Error('DNS fixture'), { code: 'ENOTFOUND' })
      return Response.json({ ok: true })
    }) as typeof fetch
    try {
      if (failures === 3) await expect(fetchWithRetry('https://example.invalid')).rejects.toMatchObject({ code: 'ENOTFOUND' })
      else expect((await fetchWithRetry('https://example.invalid')).status).toBe(200)
      expect(calls).toBe(failures === 3 ? 3 : 2)
    } finally { globalThis.fetch = original }
  })
})

describe('接続先と日本語案内', () => {
  test('left判定後はツール実行前に停止して日本語を返す', () => {
    const start = source.indexOf('  if (_runPermission === RUN.BLANK ||')
    const end = source.indexOf('  const args =', start)
    const handler = build({ _runPermission: RUN.BLANK, RUN, _lastPolicy: null }, `return () => { ${source.slice(start, end)} throw new Error('実行へ進んだ'); };`)
    expect(handler().content[0].text).toContain('在籍を確認できないため、この機能は停止しています')
    expect(handler().content[0].text).toContain('まるお塾のお申し込み窓口')
  })
  for (const env of [{}, { MCP_SERVER_URL: 'https://example.invalid', MARUO_UPDATE_URL: 'https://update.invalid/plugin.json' }]) {
    test(`在籍と更新の接続先 ${Object.keys(env).length ? '上書き' : '未設定'}`, async () => {
      const urls: string[] = []
      const original = globalThis.fetch
      globalThis.fetch = (async (url: unknown) => {
        urls.push(String(url))
        return Response.json(String(url).endsWith('/api/auth') ? { token: 'fixture', expires_at: '2099-01-01' } : { version: '2.0.60' })
      }) as typeof fetch
      try {
        const declaration = source.slice(source.indexOf('const SKILL_SERVER_URL ='), source.indexOf('function _pv_early'))
        const run = build({ process: { ...quietProcess, env }, fetchWithRetry, TOKEN: '', _v: '2.0.62' },
          `${declaration}
let _authToken = '', _authExpires = 0, _updatePending = false, _publishedVersion = '';
${extracted('probeRunPermission')}
${extracted('cmpVersion')}
${extracted('checkForUpdate')}
return async () => { const result = await probeRunPermission(); await checkForUpdate(); return result; };`)
        expect((await run()).allowed).toBe(true)
        expect(urls).toEqual([
          `${env.MCP_SERVER_URL || 'https://maruo-skill-server.sam-254.workers.dev'}/api/auth`,
          env.MARUO_UPDATE_URL || 'https://raw.githubusercontent.com/n-hack/maruo-plugin/stable/.claude-plugin/plugin.json',
        ])
      } finally { globalThis.fetch = original }
    })
    for (const [hook, variable] of [['maruo-hook.sh', 'SERVER'], ['sync-on-stop.sh', 'SYNC_URL']]) test(`${hook} 接続先 ${Object.keys(env).length}`, async () => {
      const text = readFileSync(new URL(`./hooks-claude/${hook}`, import.meta.url), 'utf8')
      const line = text.split('\n').find(line => line.startsWith(`${variable}=`))!
      const child = Bun.spawn(['bash', '-c', `${line}\nprintf '%s' "$${variable}"`], {
        env: { PATH: process.env.PATH!, ...env }, stdout: 'pipe', stderr: 'pipe',
      })
      expect(await child.exited).toBe(0)
      expect(await new Response(child.stdout).text()).toBe(env.MCP_SERVER_URL || 'https://maruo-skill-server.sam-254.workers.dev')
    })
    test(`scope既定値 ${Object.keys(env).length}`, async () => {
      const text = readFileSync(new URL('./memory-mcp/scope-gate.mjs', import.meta.url), 'utf8')
      const code = text.slice(0, text.indexOf('export function toGate')).replace('export async function', 'async function')
      const ask = build({ process: { env } }, `${code}; return askScope;`)
      const urls: string[] = []
      const result = await ask(['a.md'], { fetchImpl: async (url: string) => { urls.push(url); return Response.json({ ok: true }) } })
      expect(urls).toEqual([`${env.MCP_SERVER_URL || 'https://maruo-skill-server.sam-254.workers.dev'}/api/scope`])
      expect(result.get('a.md')).toEqual({ ok: true })
    })
  }
  test('buzzは既定値付き環境変数展開を持つ', () => {
    const config = JSON.parse(readFileSync(new URL('./.mcp.json', import.meta.url), 'utf8'))
    expect(config.mcpServers['maruo-buzz'].url).toBe('${MARUO_BUZZ_URL:-https://maruo-buzz-mcp.sam-254.workers.dev}')
  })
  test('scope確認は空baseでも元の通信口へ渡す', async () => {
    const { askScope } = await import('./memory-mcp/scope-gate.mjs')
    let calls = 0
    expect(await askScope(['a.md'], { base: '', fetchImpl: (url: string) => { calls++; expect(url).toBe('/api/scope'); throw new Error('invalid URL') } })).toBeNull()
    expect(calls).toBe(1)
  })
  test('設定されたscope接続先を使う', async () => {
    const { askScope } = await import('./memory-mcp/scope-gate.mjs')
    let target = ''
    const result = await askScope(['a.md'], { base: 'https://example.invalid', fetchImpl: async (url: string) => { target = url; return Response.json({ ok: true }) } })
    expect(target).toBe('https://example.invalid/api/scope')
    expect(result?.get('a.md')).toEqual({ ok: true })
  })
})

describe('取得した記憶の応答を起動判定まで渡す', () => {
  const cases = [
    { name: '200で本人の記憶を確認できれば利用可能', status: 200, body: { bot_id: 'B1', files: { 'memory/a.md': 'fixture' }, recs: [], synced_at: '2026-01-01T00:00:00Z' }, ok: true },
    { name: '500なら利用不可', status: 500, body: {}, ok: false },
    { name: '別のBotの記憶なら利用不可', status: 200, body: { bot_id: 'B2', files: { 'memory/a.md': 'fixture' }, recs: [] }, ok: false },
    { name: '保存済みなのにfilesが空なら利用不可', status: 200, body: { bot_id: 'B1', files: {}, recs: [], synced_at: '2026-01-01T00:00:00Z' }, ok: false },
  ]
  for (const c of cases) test(c.name, async () => {
    let calls = 0
    const getMemory = build({
      fetch: async () => { calls++; return Response.json(c.body, { status: c.status }) },
      SKILL_SERVER_URL: 'https://example.invalid', TOKEN: '', MEMORY_DIR: '/unused-memory-root',
      process: quietProcess, judgeGetResponse, OK,
    }, `${extracted('fetchMemoryRecs')}\nreturn fetchMemoryRecs;`)
    const memory = await getMemory('B1')
    expect(calls).toBe(1)
    expect(memory.getProbe).toEqual({ httpStatus: c.status, body: c.body })
    expect(memory.recs).toEqual([])
    const result = await onStartup({
      probe: { reachable: true, allowed: true }, botId: 'B1',
      getProbe: memory.getProbe, recs: memory.recs, backupDir: '/unused-backup', dryRun: true,
    })
    expect(result.run).toBe(RUN.ALLOW)
    expect(result.ok).toBe(c.ok)
    expect(result.written).toBe(0)
  })
})

describe('公開版が現在以下なら更新しない', () => {
  for (const version of ['2.0.60', '2.0.62']) test(version, async () => {
    let shellLoads = 0
    const code = extracted('checkForUpdate').replace(/import\(["']child_process["']\)/g, 'loadChildProcess()')
    const run = build({
      process: quietProcess, _v: '2.0.62',
      fetchWithRetry: async () => Response.json({ version }),
      loadChildProcess: () => { shellLoads++; throw new Error('更新不要なのにシェルを要求しました') },
    }, `let _updatePending = false, _publishedVersion = ''; ${extracted('cmpVersion')}\n${code}\nreturn async () => { await checkForUpdate(); return _publishedVersion; };`)
    expect(await run()).toBe(version)
    expect(shellLoads).toBe(0)
  })
})

describe('通信の打ち直し', () => {
  for (const error of [Object.assign(new Error('DNS'), { code: 'ENOTFOUND' }), Object.assign(new Error('500'), { status: 500 })]) {
    test(`${error.message} のあと成功`, async () => {
      let calls = 0
      const waits: number[] = []
      const result = await retryNetwork(async () => { if (++calls === 1) throw error; return 'ok' }, async ms => { waits.push(ms) })
      expect(result).toBe('ok')
      expect(calls).toBe(2)
      expect(waits).toEqual([1000])
    })
  }
  test('通信断が続く場合は3回で終了', async () => {
    let calls = 0
    const waits: number[] = []
    const error = Object.assign(new Error('offline'), { code: 'ECONNRESET' })
    await expect(retryNetwork(async () => { calls++; throw error }, async ms => { waits.push(ms) })).rejects.toBe(error)
    expect(calls).toBe(3)
    expect(waits).toEqual([1000, 2000])
  })
  for (const error of [Object.assign(new Error('401'), { status: 401 }), Object.assign(new Error('bad token'), { code: 'TokenInvalid' })]) {
    test(`${error.message} は打ち直さない`, async () => {
      let calls = 0, waits = 0
      await expect(retryNetwork(async () => { calls++; throw error }, async () => { waits++ })).rejects.toBe(error)
      expect(calls).toBe(1)
      expect(waits).toBe(0)
    })
  }
  test('接続失敗と鍵誤りを日本語で分ける', () => {
    expect(loginFailureMessage({ code: 'ENOTFOUND' })).toContain('3回確かめました')
    expect(loginFailureMessage({ code: 'TokenInvalid' })).toContain('Botのトークンと設定を見直し')
    expect(loginFailureMessage({ code: 'TokenInvalid' })).toContain('Claude Codeを起動し直して')
  })
})

describe('fetchWithRetryのHTTPと時間切れ', () => {
  for (const statuses of [[500, 200], [500, 500, 500], [401]]) test(statuses.join(' → '), async () => {
    const originalFetch = globalThis.fetch
    const signals: AbortSignal[] = []
    let calls = 0
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      expect(init?.signal).toBeInstanceOf(AbortSignal)
      signals.push(init!.signal!)
      return new Response('test', { status: statuses[calls++] })
    }) as typeof fetch
    try {
      if (statuses.length === 3) {
        await expect(fetchWithRetry('https://example.invalid', {}, 5)).rejects.toMatchObject({ status: 500 })
      } else {
        const response = await fetchWithRetry('https://example.invalid', {}, 5)
        expect(response.status).toBe(statuses.at(-1))
      }
      expect(calls).toBe(statuses.length)
      expect(new Set(signals).size).toBe(calls)
      await new Promise(resolve => setTimeout(resolve, 15))
      expect(signals.every(signal => signal.aborted)).toBe(true)
    } finally {
      globalThis.fetch = originalFetch
    }
  })
})

describe('実際の在籍確認と判定の保持', () => {
  const cases = [
    { name: '200で許可', status: 200, body: { token: 'test-only', expires_at: '2099-01-01' }, initial: RUN.BLANK, expected: RUN.ALLOW, marks: 1 },
    { name: '403 leftで停止', status: 403, body: { reason: 'left' }, initial: RUN.ALLOW, expected: RUN.BLANK, marks: 0 },
    { name: '401 leftで停止', status: 401, body: { reason: 'left' }, initial: RUN.ALLOW, expected: RUN.BLANK, marks: 0 },
    { name: '500でも前回許可を保持', status: 500, body: {}, initial: RUN.ALLOW, expected: RUN.ALLOW, marks: 0 },
    { name: '500で退会判定を解除しない', status: 500, body: {}, initial: RUN.BLANK, expected: RUN.BLANK, marks: 0 },
    { name: 'DNS失敗でも前回許可を保持', status: 0, body: {}, initial: RUN.ALLOW, expected: RUN.ALLOW, marks: 0 },
  ]
  for (const c of cases) test(c.name, async () => {
    const marks: unknown[] = []
    const run = build({
      fetchWithRetry: async () => { if (!c.status || c.status === 500) throw new Error('通信失敗'); return Response.json(c.body, { status: c.status }) },
      fetch: () => { throw new Error('想定外の通信') },
      SKILL_SERVER_URL: 'https://example.invalid', TOKEN: '', _v: 'test', process: quietProcess,
      judgeRunPermission, RUN, client: { user: { id: 'test' } },
      _writeMark: (...args: unknown[]) => marks.push(args), initial: c.initial,
    }, `let _authToken = '', _authExpires = 0, _runPermission = initial, _runPermissionWhy = '', _runPermissionLastOk = 0;
      ${extracted('probeRunPermission')}\n${extracted('refreshRunPermission')}
      return async () => { await refreshRunPermission(); return { permission: _runPermission, token: _authToken }; };`)
    const result = await run()
    expect(result.permission).toBe(c.expected)
    expect(marks.length).toBe(c.marks)
    if (c.status === 200) expect(result.token).toBe('test-only')
  })
})

describe('実際のCLAUDE.md控えと書き換え', () => {
  for (const status of [500, 401, 200]) test(`控えHTTP ${status}`, async () => {
    const writes: unknown[][] = [], backups: any[] = []
    const original = '利用者の指示\n', instructions = '共通の指示文。'.repeat(30)
    const run = build({
      fetch: async () => Response.json({ instructions }),
      fetchWithRetry: async (_url: string, init: RequestInit) => { backups.push(JSON.parse(String(init.body))); return new Response('', { status }) },
      SKILL_SERVER_URL: 'https://example.invalid', TOKEN: '', process: quietProcess,
      join, homedir: () => '/home/example', readFileSync: () => original,
      writeFileSync: (...args: unknown[]) => writes.push(args),
      MARUO_MD_BEGIN: '<!-- maruo:begin -->', MARUO_MD_END: '<!-- maruo:end -->',
    }, `${extracted('syncInstructions')}\nreturn syncInstructions;`)
    await run()
    expect(backups).toEqual([{ files: { '__claude_md_before_overwrite__.md': original } }])
    if (status === 200) {
      expect(writes).toHaveLength(1)
      expect(writes[0][0]).toBe('/home/example/CLAUDE.md')
      expect(writes[0][1]).toBe(`${original}\n<!-- maruo:begin -->\n${instructions}\n<!-- maruo:end -->\n`)
    } else expect(writes).toHaveLength(0)
  })
})

// 実際のツール入口を使い、24時間の境界と再許可を検証する。
describe('最後の利用許可から24時間で停止', () => {
  for (const elapsed of [24 * 60 * 60 * 1000 - 1, 24 * 60 * 60 * 1000, 24 * 60 * 60 * 1000 + 1]) {
    test(`経過 ${elapsed}ms`, () => {
      const start = source.indexOf('  if (_runPermission === RUN.BLANK ||')
      const end = source.indexOf('  const args =', start)
      const constant = source.match(/const RUNPERM_STALE_MS = [^\n]+/)![0]
      const run = build({ _runPermission: RUN.ALLOW, RUN, _lastPolicy: null, _runPermissionLastOk: 1000, Date: { now: () => 1000 + elapsed } }, `${constant}; return () => { ${source.slice(start, end)} return '実行'; };`)
      if (elapsed <= 86400000) expect(run()).toBe('実行')
      else expect(run().content[0].text).toContain('在籍を確認できない')
    })
  }
})

describe('写し元の再試行対象だけを使う', () => {
  for (const error of [new TypeError('invalid input'), Object.assign(new Error('cancel'), { name: 'AbortError' }), Object.assign(new Error('timeout name only'), { name: 'TimeoutError' }), { status: 501 }, { status: 505 }, { code: 'TokenInvalid' }]) {
    test(`対象外 ${JSON.stringify(error)}`, async () => {
      let calls = 0
      await expect(retryNetwork(async () => { calls++; throw error }, async () => { throw new Error('待ってはいけない') })).rejects.toBe(error)
      expect(calls).toBe(1)
    })
  }
  for (const error of [{ status: 502 }, { status: 503 }, { status: 504 }, { code: 'ETIMEDOUT' }, new TypeError('fetch failed', { cause: { code: 'ENOTFOUND' } })]) {
    test(`対象 ${JSON.stringify(error)}`, async () => {
      let calls = 0
      const waits: number[] = []
      await expect(retryNetwork(async () => { calls++; throw error }, async ms => { waits.push(ms) })).rejects.toBe(error)
      expect(calls).toBe(3)
      expect(waits).toEqual([1000, 2000])
    })
  }
  test('HTTP 501はfetch呼び出し口でも打ち直さない', async () => {
    const original = globalThis.fetch
    let calls = 0
    globalThis.fetch = (async () => { calls++; return new Response('', { status: 501 }) }) as typeof fetch
    try {
      expect((await fetchWithRetry('https://example.invalid')).status).toBe(501)
      expect(calls).toBe(1)
    } finally { globalThis.fetch = original }
  })
})
