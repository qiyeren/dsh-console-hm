import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { apply, CMD_PATH, SESSIONS_PATH, STATE_PATH } from '../index.js'
import { createSessionResume } from '../session-resume.mjs'

// Use the same command and list handlers as the panel, with an isolated host.
async function mount(t, ctl, extra = {}) {
  const home = mkdtempSync(path.join(os.tmpdir(), 'hm-resume-'))
  t.mock.method(os, 'homedir', () => home)
  t.mock.method(os, 'tmpdir', () => home)
  const routes = new Map()
  const listeners = new Map()
  const disposers = []
  const services = {
    sessionController: ctl,
    connection: { fetch: { register(route) { routes.set(route.path, route.fetch) } } },
    ...extra
  }
  const ctx = {
    get: key => services[key],
    logger: { info() {}, warn() {}, error() {} },
    on(name, fn) { listeners.set(name, fn); return () => listeners.delete(name) },
    effect(setup) { disposers.push(setup()) }
  }
  t.after(() => {
    for (const dispose of disposers.reverse()) dispose?.()
    rmSync(home, { recursive: true, force: true })
  })
  await apply(ctx, { port: 0 })
  async function request(path, body) {
    const init = body ? { method: 'POST', body: JSON.stringify(body) } : {}
    const r = await routes.get(path)(new Request('http://localhost' + path, init))
    return r.json()
  }
  return {
    ctx, emit: (name, ...args) => listeners.get(name)?.(...args),
    state: () => request(STATE_PATH),
    command: (op, payload) => request(CMD_PATH, { op, payload }),
    list: () => request(SESSIONS_PATH)
  }
}

test('warm detail reads the actual session header without listing every workspace', async t => {
  let scans = 0
  const pages = []
  const app = await mount(t, {
    list: async () => { scans++; return { items: [] } },
    projections: async () => ({ asOfSeq: 1, values: {} }),
    page: async req => { pages.push(req.address); return { records: [] } }
  }, { sessions: { get: id => ({ header: id === 'child'
    ? { id, origin: 'subagent', parentSession: 'parent' } : { id }, log: [] }) } })
  const baseline = scans
  for (const sessionId of ['parent', 'child']) {
    const r = await app.command('detail', { sessionId })
    assert.equal(r.result?.degraded, undefined)
  }
  assert.equal(scans, baseline, 'detail should not trigger a full list scan')
  assert.deepEqual(pages, [
    { kind: 'session', sessionId: 'parent' },
    { kind: 'subagent', parentSessionId: 'parent', childSessionId: 'child', mode: 'unknown' }
  ])
})

test('a reconnect burst shares the startup list, including cold child routing and filtering', async t => {
  let scans = 0
  const items = [
    { sessionId: 'main', title: 'Main', running: false },
    { sessionId: 'child', title: 'Child', origin: 'subagent', parentSessionId: 'main' },
    { sessionId: 'blank', title: '' }
  ]
  const addresses = []
  const app = await mount(t, {
    list: async () => { scans++; return { items } },
    projections: async () => ({ asOfSeq: 7, values: {} }),
    page: async req => { addresses.push(req.address); return { records: [] } }
  })
  const [a, b] = await Promise.all([app.list(), app.command('sessions', { includeSub: true }),
    app.command('detail', { sessionId: 'child' })])
  assert.deepEqual(a.sessions.map(s => s.id), ['main'])
  assert.deepEqual(b.result.map(s => s.id), ['main', 'child'])
  assert.equal(addresses[0].parentSessionId, 'main')
  assert.equal(scans, 1)
})

test('return after two minutes serves existing rows before one refresh, not minutes-old rows forever', async () => {
  let clock = 0, scans = 0
  const next = Promise.withResolvers()
  const cache = createSessionResume(async () => {
    scans++
    if (scans === 2) return next.promise
    return [{ id: 'a', title: scans === 1 ? 'initial' : 'fresh' }]
  }, { now: () => clock })
  await cache.list()
  clock = 120000
  assert.equal(scans, 1)
  const burst = Promise.all([cache.list(), cache.list()])
  const result = await Promise.race([burst, new Promise(resolve => setImmediate(() => resolve(null)))])
  assert.equal(result?.[0][0].title, 'initial')
  assert.equal(result[1][0].title, 'initial')
  assert.equal(scans, 2)
  next.resolve([{ id: 'a', title: 'updated' }])
  await new Promise(resolve => setImmediate(resolve))
  assert.equal((await cache.list())[0].title, 'updated')
  clock += 301000
  assert.equal((await cache.list())[0].title, 'fresh')
})

test('display refreshes activity, read state and flags immediately and rechecks visibility', async t => {
  const workspace = { archivedSessionIds: [], pinnedSessionIds: [] }
  const items = [{ id: 'a', title: 'A', updatedAt: 10 }, { id: 'b', title: 'B', updatedAt: 2 }]
  let scans = 0, hidden = ''
  const app = await mount(t, { list: async () => { scans++; return { items } } }, {
    workspaceRegistry: workspace, remoteAccess: { allows: ({ id }) => id !== hidden }
  })
  await app.list()
  app.emit('api-session/status', 'b', true)
  app.emit('api-session/activity', 'b', 20)
  workspace.archivedSessionIds.push('a')
  workspace.pinnedSessionIds.push('b')
  t.mock.timers.enable({ apis: ['setTimeout'] })
  await app.command('markRead', { ids: [{ sessionId: 'b', at: 12 }] })
  const [b, a] = (await app.list()).sessions
  assert.equal(b.id, 'b')
  assert.equal(b.running, true)
  assert.equal(b.updatedAt, 20)
  assert.equal(b.readAt, 12)
  assert.equal(b.pinned, true)
  assert.equal(a.archived, true)
  hidden = 'a'
  app.emit('api-session/status', 'b', false)
  const visible = (await app.command('sessions')).result
  assert.deepEqual(visible.map(s => s.id), ['b'])
  assert.equal(visible[0].running, false)
  assert.equal(scans, 1)
})

test('create, rename, removal and scoped reads cannot resurrect a previous list', async t => {
  let items = [{ id: 'one', title: 'First' }]
  const app = await mount(t, { list: async () => ({ items }) })
  assert.equal((await app.list()).count, 1)
  items = [...items, { id: 'two', title: 'Second' }]
  app.emit('api-session/added', { sessionId: 'two' })
  assert.equal((await app.list()).count, 2)
  items[1].title = 'Renamed'
  app.emit('session/event', { id: 'two' }, { type: 'session/title' })
  assert.equal((await app.list()).sessions[1].title, 'Renamed')
  items = items.slice(1)
  app.emit('api-session/removed', 'one')
  assert.deepEqual((await app.list()).sessions.map(s => s.id), ['two'])
  app.ctx.invocation = { request: { method: 'list' } }
  items = []
  assert.equal((await app.list()).count, 0)
  app.ctx.invocation = undefined
  assert.equal((await app.list()).count, 1)
})

test('first prompt makes a previously blank session visible and gets its real title', async t => {
  const row = { id: 'empty', title: '', updatedAt: 1 }
  const app = await mount(t, { list: async () => ({ items: [row] }) })
  assert.equal((await app.list()).count, 0)
  row.title = 'First prompt'
  app.emit('api-session/activity', row.id, 14)
  assert.equal((await app.list()).sessions[0]?.title, 'First prompt')
})

test('a slow list cannot return a deleted row after a newer scan has finished', async () => {
  const slow = Promise.withResolvers()
  let scans = 0
  const cache = createSessionResume(() => ++scans === 1 ? slow.promise : [{ id: 'kept' }])
  const oldList = cache.list()
  const oldDetail = cache.find('removed')
  await Promise.resolve()
  cache.invalidate()
  assert.deepEqual(await cache.list(), [{ id: 'kept' }])
  slow.resolve([{ id: 'removed' }])
  assert.deepEqual(await oldList, [{ id: 'kept' }])
  assert.equal(await oldDetail, undefined)
  assert.deepEqual(await cache.list(), [{ id: 'kept' }])
  assert.equal(scans, 2)
})

test('a hidden child cannot supply its cached parent address to a detail request', async t => {
  let allowed = true
  const pages = []
  const app = await mount(t, {
    list: async () => ({ items: allowed ? [{ id: 'child', origin: 'subagent', parentSessionId: 'parent' }] : [] }),
    projections: async () => ({ asOfSeq: 9, values: {} }),
    page: async req => { pages.push(req.address); return { records: [] } }
  }, { remoteAccess: { allows: () => allowed } })
  await app.command('sessions', { includeSub: true })
  allowed = false
  const denied = await app.command('detail', { sessionId: 'child' })
  assert.equal(denied.ok, false)
  assert.equal(pages.length, 0)
})

test('failed background reads drop the old list; the next request can retry', async () => {
  let clock = 0, scans = 0
  const cache = createSessionResume(async () => {
    if (++scans === 2) throw new Error('offline')
    return [{ id: String(scans) }]
  }, { now: () => clock })
  await cache.list()
  clock += 20000
  assert.equal((await cache.list())[0].id, '1')
  await new Promise(resolve => setImmediate(resolve))
  assert.equal((await cache.list())[0].id, '3')
})

test('replay status and activity received while loading; disposal must not restart a scan', async () => {
  const slow = Promise.withResolvers()
  let scans = 0
  const cache = createSessionResume(() => { scans++; return slow.promise })
  const waiting = cache.list()
  cache.update('a', { running: true })
  cache.update('a', { updatedAt: 8 })
  slow.resolve([{ id: 'b', updatedAt: 5 }, { id: 'a', updatedAt: 1, running: false }])
  assert.deepEqual((await waiting)[0], { id: 'a', updatedAt: 8, running: true })
  cache.invalidate()
  const leaving = cache.list()
  await Promise.resolve()
  cache.dispose()
  await assert.rejects(leaving, /disposed/)
  assert.equal(scans, 2)
})

test('pin does not use the display snapshot to establish existence', async t => {
  let items = [{ id: 'gone', title: 'Before' }]
  let pins = 0
  const app = await mount(t, { list: async () => ({ items }) }, {
    workspaceRegistry: { pinnedSessionIds: [], pinSession() { pins++ } }
  })
  assert.equal((await app.list()).count, 1)
  items = []
  assert.equal((await app.command('pin', { sessionId: 'gone' })).ok, false)
  assert.equal(pins, 0)
})

test('paired mobile RPC and HTTP list share one scan without mixing their formats', async t => {
  let scans = 0, hidden = ''
  const items = [
    { sessionId: 'a', title: 'Raw', workspaceId: 'workspace', cwd: 'work', updatedAt: 20,
      projections: { values: { title: 'Projected' } }, modelSelection: { lastUsed: 'native' } },
    { id: 'b', projections: { values: { title: 'Fallback' } }, updatedAt: 12 },
    { id: 'child', origin: 'subagent', title: 'Child' },
    { id: 'empty', title: '' }
  ]
  const app = await mount(t, { list: async () => { scans++; return { items: items.filter(s => (s.id || s.sessionId) !== hidden) } } }, {
    remoteAccess: { allows: ({ id }) => hidden !== id }
  })
  const { port, code } = await app.state()
  const url = 'http://127.0.0.1:' + port + '/mp/'
  const pair = await fetch(url + 'pair/accept', { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ token: code }) })
  assert.equal(pair.status, 200)
  const cookie = pair.headers.get('set-cookie').split(';')[0]
  await pair.arrayBuffer()
  async function rpc(name, payload = {}) {
    const r = await fetch(url + 'api/' + name, { method: 'POST', headers: { cookie },
      body: JSON.stringify({ rpcId: 'resume', payload }) })
    const body = await r.json()
    assert.equal(body.result?.ok, true)
    return body.result.value
  }
  const [normal, mobile, workspaces] = await Promise.all([app.list(), rpc('session.list'), rpc('workspace.list')])
  assert.deepEqual(normal.sessions.map(s => s.title), ['Projected', 'Fallback'])
  assert.deepEqual(mobile.items.map(s => s.title), ['Raw', 'Fallback', ''])
  assert.equal(mobile.items[0].model, 'native')
  assert.equal(workspaces.items[0].workspaceId, 'workspace')
  assert.equal(workspaces.items[1].title, '')
  await rpc('session.pin', { sessionId: 'b', pinned: true })
  hidden = 'a'
  const visible = await rpc('session.list')
  assert.equal(visible.items[0].sessionId, 'b')
  assert.equal(visible.items[0].pinned, true)
  assert.equal(scans, 1)

  // A new session invalidates all three views, but page two is not a new scan.
  for (let i = 1; i <= 23; i++) items.push({ id: 'more-' + i, title: 'More', updatedAt: 100 + i })
  app.emit('api-session/added', { sessionId: 'more-23' })
  const first = await rpc('session.list')
  assert.equal(first.hasMore, true)
  assert.equal(first.items.length, 20)
  const next = await rpc('session.list', { cursor: first.nextCursor })
  assert.equal(next.hasMore, false)
  assert.equal(next.items.length, 5)
  assert.equal(new Set([...first.items, ...next.items].map(s => s.sessionId)).size, 25)
  assert.equal(scans, 2)
})
