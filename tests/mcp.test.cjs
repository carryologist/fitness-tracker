const { test } = require('node:test')
const assert = require('node:assert/strict')
const { readFileSync } = require('node:fs')
const { resolve } = require('node:path')
const vm = require('node:vm')
const ts = require('typescript')

function loadTs(path, mocks = {}, globals = {}) {
  const { outputText } = ts.transpileModule(readFileSync(resolve(__dirname, '..', path), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  })
  const exports = {}
  vm.runInNewContext(outputText, {
    exports, require: name => mocks[name] ?? require(name),
    Buffer, Date, process, Request, Response, Headers, URL, console, ...globals,
  })
  return exports
}

function fixture(limits = {}) {
  const token = 'test-token-for-mcp-security'
  const freeWeights = loadTs('src/lib/freeWeights.ts')
  const audits = []
  let mutationCount = 0
  const row = { id: 'workout', date: new Date('2026-10-12T12:00:00Z'), source: 'Gym', activity: 'Cycling', minutes: 30, deletedAt: null }
  const prisma = {
    workoutSession: {
      findMany: async () => [row], findUnique: async () => row,
      create: async ({ data }) => { mutationCount++; return { id: 'created', ...data } },
      update: async ({ data }) => ({ ...row, ...data }),
    },
    goal: { findMany: async () => [] },
    freeWeightProgress: { findMany: async () => [], upsert: async ({ create }) => create },
    pelotonCredential: { findFirst: async () => null },
    tonalCredential: { findFirst: async () => null },
  }
  const result = { synced: 1, updated: 0, skipped: 0, total: 1 }
  const route = loadTs('src/app/api/mcp/[transport]/route.ts', {
    '@/lib/prisma': { default: prisma },
    '@/lib/api-auth': { isValidApiToken: value => value === token },
    '@/lib/peloton-sync': { runPelotonSync: async () => result },
    '@/lib/tonal-sync': { runTonalSync: async () => result },
    '@/lib/freeWeights': freeWeights,
    '@/lib/workout-date': loadTs('src/lib/workout-date.ts'),
    '@/lib/calendar': loadTs('src/lib/calendar.ts'),
    '@/lib/rate-limit': { limitMcp: () => null, limitSync: () => null, limitMutation: () => null, ...limits },
    '@/lib/audit-log': { logAudit: async (req, _session, action) => audits.push({ action, path: new URL(req.url).pathname }) },
  })
  let id = 0
  async function rpc(method, params, { bearer = token, protocol = '2025-11-25' } = {}) {
    if (protocol === '2026-07-28') {
      params = { ...params, _meta: {
        'io.modelcontextprotocol/protocolVersion': protocol,
        'io.modelcontextprotocol/clientCapabilities': {},
        'io.modelcontextprotocol/clientInfo': { name: 'regression-test', version: '1' },
      } }
    }
    const headers = { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', 'MCP-Protocol-Version': protocol }
    if (protocol === '2026-07-28') {
      headers['MCP-Method'] = method
      if (params.name) headers['MCP-Name'] = params.name
    }
    if (bearer) headers.Authorization = `Bearer ${bearer}`
    const res = await route.POST(new Request('https://fitness.example/api/mcp/mcp', {
      method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }),
    }))
    const text = await res.text()
    let body
    if (res.headers.get('content-type')?.includes('text/event-stream')) {
      const line = text.split('\n').find(line => line.startsWith('data: '))
      body = line ? JSON.parse(line.slice(6)) : null
    } else {
      body = text ? JSON.parse(text) : null
    }
    return { res, body }
  }
  return { rpc, audits, freeWeights, prisma, mutationCount: () => mutationCount }
}

test('MCP calendar filters exclude UTC boundary rides and return Pacific dates', async () => {
  const { rpc, prisma } = fixture()
  const rows = [
    { id: 'q3', date: new Date('2026-10-01T05:02:50Z'), minutes: 15 },
    { id: 'q4', date: new Date('2026-10-01T07:00:00Z'), minutes: 30 },
    { id: 'last', date: new Date('2027-01-01T07:59:59Z'), minutes: 45 },
    { id: 'next', date: new Date('2027-01-01T08:00:00Z'), minutes: 60 },
  ]
  let query
  prisma.workoutSession.findMany = async args => {
    query = args
    return rows.filter(row => (!args.where.date?.gte || row.date >= args.where.date.gte) &&
      (!args.where.date?.lt || row.date < args.where.date.lt))
  }
  const called = await rpc('tools/call', { name: 'list_workouts', arguments: { year: 2026, quarter: 4, limit: 1000 } })
  assert.notEqual(called.body.result.isError, true)
  const data = JSON.parse(called.body.result.content[0].text)
  assert.equal(query.where.date.gte.toISOString(), '2026-10-01T07:00:00.000Z')
  assert.equal(query.where.date.lt.toISOString(), '2027-01-01T08:00:00.000Z')
  assert.equal(query.where.deletedAt, null)
  assert.equal(query.take, 1000)
  assert.equal(data.timeZone, 'America/Los_Angeles')
  assert.deepEqual(data.workouts.map(row => [row.id, row.workoutDate]), [['q4', '2026-10-01'], ['last', '2026-12-31']])
  assert.ok(data.workouts.every(row => row.timeZone === data.timeZone))
  assert.equal(data.workouts.reduce((sum, row) => sum + row.minutes, 0), 75)

  prisma.workoutSession.findUnique = async () => rows[0]
  const single = await rpc('tools/call', { name: 'get_workout', arguments: { id: 'q3' } })
  const workout = JSON.parse(single.body.result.content[0].text)
  assert.equal(workout.date, '2026-10-01T05:02:50.000Z')
  assert.equal(workout.workoutDate, '2026-09-30')
  assert.equal(workout.timeZone, data.timeZone)
})

test('MCP inclusive calendar ranges handle DST and intersect exact since timestamps', async () => {
  const { rpc, prisma } = fixture()
  let query
  prisma.workoutSession.findMany = async args => { query = args; return [] }
  const call = arguments_ => rpc('tools/call', { name: 'list_workouts', arguments: arguments_ })
  await call({ startDate: '2026-03-08', endDate: '2026-03-08' })
  assert.equal(query.where.date.gte.toISOString(), '2026-03-08T08:00:00.000Z')
  assert.equal(query.where.date.lt.toISOString(), '2026-03-09T07:00:00.000Z')
  await call({ year: 2026, quarter: 4, startDate: '2026-11-01', endDate: '2026-11-01', since: '2026-11-01T08:30:00Z', source: 'Tonal', activity: 'Weight Lifting' })
  assert.equal(query.where.date.gte.toISOString(), '2026-11-01T08:30:00.000Z')
  assert.equal(query.where.date.lt.toISOString(), '2026-11-02T08:00:00.000Z')
  assert.equal(query.where.source, 'Tonal')
  assert.equal(query.where.activity, 'Weight Lifting')
  await call({ year: 2026, quarter: 4, since: '2026-01-01T00:00:00Z' })
  assert.equal(query.where.date.gte.toISOString(), '2026-10-01T07:00:00.000Z')
  await call({})
  assert.equal(query.where.date, undefined)
})

test('MCP rejects invalid dates and conflicting period filters before querying', async () => {
  const { rpc, prisma } = fixture()
  let reads = 0
  prisma.workoutSession.findMany = async () => { reads++; return [] }
  for (const args of [
    { quarter: 4 }, { year: 2026, quarter: 5 },
    { startDate: '2026-02-30' }, { endDate: '2026-13-01' },
    { startDate: '2026-12-07T00:00:00Z' }, { startDate: '' },
    { startDate: '2026-12-08', endDate: '2026-12-07' },
    { year: 2026, quarter: 4, endDate: '2026-09-30' },
    { year: 2026, since: '2027-01-01T08:00:00Z' },
  ]) {
    const called = await rpc('tools/call', { name: 'list_workouts', arguments: args })
    assert.ok(called.body.error || called.body.result.isError, JSON.stringify(args))
  }
  assert.equal(reads, 0)
})

test('real MCP handler rejects missing or invalid bearer tokens', async () => {
  const { rpc } = fixture()
  for (const bearer of [null, 'invalid']) {
    assert.equal((await rpc('tools/list', {}, { bearer })).res.status, 401)
  }
})

test('SDK v2 preserves discovery and every existing tool for Streamable HTTP clients', async () => {
  const { rpc, audits, freeWeights } = fixture()
  const init = await rpc('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'regression-test', version: '1' } })
  assert.equal(init.res.status, 200)
  assert.equal(init.body.result.serverInfo.name, 'fitness-tracker')
  const calls = {
    list_workouts: {}, get_workout: { id: 'workout' },
    create_workout: { date: '2026-10-12', source: 'Gym', activity: 'Cycling', minutes: 30 },
    update_workout: { id: 'workout', minutes: 45 }, delete_workout: { id: 'workout' },
    list_freeweight_progress: {},
    set_freeweight_progress: { exerciseId: freeWeights.FREE_WEIGHT_ROUTINES[0].exercises[0].id, reps: 10, weightPerDumbbell: 10 },
    list_goals: {}, peloton_status: {}, sync_peloton: {}, tonal_status: {}, sync_tonal: {},
  }
  const listed = await rpc('tools/list', {})
  assert.equal(listed.res.status, 200)
  assert.deepEqual(listed.body.result.tools.map(tool => tool.name).sort(), Object.keys(calls).sort())
  for (const [name, args] of Object.entries(calls)) {
    const called = await rpc('tools/call', { name, arguments: args })
    assert.equal(called.res.status, 200, name)
    assert.equal(called.body.error, undefined, name)
    assert.notEqual(called.body.result.isError, true, name)
    assert.ok(called.body.result.content.length, name)
  }
  assert.equal(audits.length, 6)
  assert.ok(audits.every(row => row.path === '/api/mcp/mcp'))
  const invalid = await rpc('tools/call', { name: 'create_workout', arguments: { date: '2026-10-12', source: 'Gym', activity: 'Cycling', minutes: -1 } })
  assert.ok(invalid.body.error || invalid.body.result?.isError)
})

test('current MCP protocol supports authenticated discovery', async () => {
  const { rpc, audits } = fixture()
  const { res, body } = await rpc('server/discover', {}, { protocol: '2026-07-28' })
  assert.equal(res.status, 200, JSON.stringify(body))
  assert.equal(body.error, undefined)
  assert.ok(body.result)
  const called = await rpc('tools/call', {
    name: 'create_workout', arguments: { date: '2026-10-12', source: 'Gym', activity: 'Cycling', minutes: 30 },
  }, { protocol: '2026-07-28' })
  assert.equal(called.res.status, 200, JSON.stringify(called.body))
  assert.equal(called.body.error, undefined)
  assert.notEqual(called.body.result.isError, true)
  assert.equal(audits.length, 1)
})

test('read-only MCP discovery does not consume sync quota, and exhausted mutation quota blocks writes', async () => {
  const limits = loadTs('src/lib/rate-limit.ts')
  const { rpc } = fixture(limits)
  for (let i = 0; i < 12; i++) assert.equal((await rpc('tools/list', {})).res.status, 200)
  const synced = await rpc('tools/call', { name: 'sync_peloton', arguments: { limit: 50 } })
  assert.equal(synced.body.result.isError, undefined)
  const denied = fixture({ limitMutation: () => new Response('{}', { status: 429 }) })
  const result = await denied.rpc('tools/call', { name: 'create_workout', arguments: { date: '2026-10-12', source: 'Gym', activity: 'Cycling', minutes: 30 } })
  assert.equal(result.body.result.isError, true)
  assert.equal(denied.audits.length, 0)
  assert.equal(denied.mutationCount(), 0)
})
