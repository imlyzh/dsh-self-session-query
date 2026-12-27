// Run in DSH with ELECTRON_RUN_AS_NODE=1 "$DSH_NODE_EXECUTABLE" --test test/self-session-query.test.mjs
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setImmediate as nextTurn } from 'node:timers/promises'
import { runInNewContext } from 'node:vm'
import * as plugin from '../index.js'

const { apply, inject, name } = plugin

// Resolve the same services and validators that the Host ships, including inside app.asar.
const host = createRequire(join(process.env.DSH_INSTALL_DIR, 'package.json'))
const { Context } = host('@deepseek-ai/cordis')
const { createScope } = host('@deepseek-ai/dsh-scope')
const { BackendRegistry } = host('@deepseek-ai/dsh-storage')
const { JsonStorageBackend } = host('@deepseek-ai/dsh-storage-json')
const { ToolsService, assertSupportedJsonSchema, validateJsonSchemaValue } = host('@deepseek-ai/dsh-tools')
const { parse } = host('yaml')

const SEARCH = 'current_session_search'
const READ = 'current_session_event_read'
const TRACE = 'current_session_event_trace'
const timestamp = Date.parse('2026-05-01T00:00:00Z')
const event = (seq, type, data) => ({ seq, type, time: timestamp, data })
const text = value => ({ type: 'text', text: value })

function fixture({ config = { defaultEnabled: true }, step = 20, caps, sessionId = 'caller', returnedId = sessionId } = {}) {
  const session = { id: sessionId }
  const exec = { agent: { session }, signal: new AbortController().signal }
  const target = event(8, 'user/message', { content: [text('target body')] })
  const replies = {
    searchSession: { sessionId: returnedId, items: [], complete: true, hasMore: false },
    readEvent: { session: { id: returnedId }, target, events: [target] },
    traceEvent: {
      session: { id: returnedId },
      target: { sessionId: returnedId, seq: 8, type: 'user/message', time: timestamp, surface: 'current' },
      replacementChain: [], replacedEventSeqs: [], sourceEventSeqs: [], derivedEventSeqs: [],
    },
  }
  const calls = []
  const record = method => async (request, options) => {
    const signal = method === 'searchSession' ? options?.signal : options
    calls.push({ method, request, signal })
    return replies[method]
  }
  const tools = {}
  const ctx = {
    tools: {
      register(tool) {
        assert.ok(!Object.hasOwn(tools, tool.name), `Duplicate registration of ${tool.name}`)
        tools[tool.name] = tool
        return () => { delete tools[tool.name] }
      },
    },
    agents: { turnBoundaryOf: caller => caller === session ? { lastStepStartSeq: step } : undefined },
    sessionSearch: {
      capabilities: () => ({
        enabled: true, maxLimit: 100,
        indexedFields: ['title', 'prompt', 'response', 'thinking', 'tool-call', 'tool-result'],
        ...caps,
      }),
      searchSession: record('searchSession'),
    },
    sessionQuery: { readEvent: record('readEvent'), traceEvent: record('traceEvent') },
  }
  apply(ctx, config)
  const search = args => tools[SEARCH].execute({ query: 'needle', ...args }, exec)
  return { tools, ctx, calls, replies, exec, search }
}

test('plugin registers exactly the three current-session tools with default limits', async () => {
  assert.equal(name, 'self-session-query')
  assert.deepEqual([...inject].sort(), ['agents', 'sessionQuery', 'tools'])
  const { tools, calls, search } = fixture()
  assert.deepEqual(Object.keys(tools).sort(), [READ, TRACE, SEARCH])
  for (const tool of Object.values(tools)) assert.equal(tool.timeoutMs, 30_000)
  await search()
  assert.equal(calls[0].request.limit, 50)
})

test('custom limits apply to search and all tools use the configured timeout', async () => {
  const { tools, calls, search } = fixture({ config: { defaultEnabled: true, maxSearchResults: 7, searchTimeoutMs: 1200 } })
  await search()
  assert.equal(calls[0].request.limit, 7)
  for (const tool of Object.values(tools)) assert.equal(tool.timeoutMs, 1200)
  for (const searchTimeoutMs of [1, 2_147_483_647]) {
    assert.equal(fixture({ config: { searchTimeoutMs } }).tools[SEARCH].timeoutMs, searchTimeoutMs)
  }
})

test('defaultEnabled accepts only a boolean', () => {
  for (const defaultEnabled of [0, 1, 'true', 'false', null, {}, []]) {
    assert.throws(() => fixture({ config: { defaultEnabled } }), /defaultEnabled/)
  }
})

test('config rejects unknown keys, arrays and primitive values', () => {
  assert.throws(() => fixture({ config: { maxResult: 5 } }), /maxResult/)
  for (const config of [false, 3, 'config', []]) assert.throws(() => fixture({ config }), /config/i)
})

test('config accepts only positive safe integers within the timer range', () => {
  for (const key of ['maxSearchResults', 'searchTimeoutMs']) {
    for (const value of [0, -1, 2.5, '5', Number.MAX_SAFE_INTEGER + 1]) {
      assert.throws(() => fixture({ config: { [key]: value } }), new RegExp(key), `${key} = ${value}`)
    }
  }
  assert.throws(() => fixture({ config: { searchTimeoutMs: 2_147_483_648 } }), /searchTimeoutMs/)
})

for (const [id, method, args, kind, title] of [
  [SEARCH, 'searchSession', { query: 'needle' }, 'search', /search/i],
  [READ, 'readEvent', { seq: 8 }, 'read', /read.*8/i],
  [TRACE, 'traceEvent', { seq: 8 }, 'read', /trace.*8/i],
]) {
  test(`${id} rejects direct execution by default and when explicitly disabled`, async () => {
    for (const config of [{}, { defaultEnabled: false }]) {
      const { tools, exec, calls, ctx } = fixture({ config })
      ctx.sessionSearch.capabilities = () => calls.push('capabilities')
      ctx.sessionQuery.readTitle = () => calls.push('readTitle')
      await assert.rejects(tools[id].execute(args, exec), { code: 'SESSION_QUERY_TOOL_DISABLED' })
      assert.deepEqual(calls, [])
    }
  })

  test(`${id} has a closed DSH schema and renders its validated output as text`, async () => {
    const { tools, exec } = fixture()
    const tool = tools[id]
    const { parameters, output } = tool
    assertSupportedJsonSchema(parameters)
    assertSupportedJsonSchema(output.schema)
    assert.equal(parameters.type, 'object')
    assert.equal(parameters.additionalProperties, false)
    assert.ok(!('session_id' in parameters.properties))
    assert.deepEqual(validateJsonSchemaValue(parameters, args), [])
    const optional = {
      [SEARCH]: { fields: ['prompt'], seq_from: 0, seq_to: 4, time_from: '2026-05-01T00:00:00Z', time_to: '2026-05-02T00:00:00Z' },
      [READ]: { before: 1, after: 2 },
    }
    assert.deepEqual(validateJsonSchemaValue(parameters, { ...args, ...optional[id] }), [])
    assert.ok(validateJsonSchemaValue(parameters, {}).length > 0)
    for (const key of ['session_id', 'sessionId']) {
      const errors = validateJsonSchemaValue(parameters, { ...args, [key]: 'other' })
      assert.match(errors.join(' '), new RegExp(key))
    }
    const value = await tool.execute(args, exec)
    assert.equal(output.schema.type, 'string')
    assert.deepEqual(validateJsonSchemaValue(output.schema, value), [])
    assert.deepEqual(await output.render(args, value), [text(value)])
    const card = tool.presentCall(args)
    assert.equal(card.card, 'generic')
    assert.equal(card.kind, kind)
    assert.match(card.title, title)
    assert.deepEqual(card.rawInput, id === SEARCH ? 'needle' : { seq: 8 })
  })

  test(`${id} binds the request to the executing session and forwards its signal`, async () => {
    const { tools, calls, exec } = fixture({ sessionId: `caller-${method}` })
    await tools[id].execute(args, exec)
    assert.equal(calls.length, 1)
    assert.equal(calls[0].method, method)
    assert.equal(calls[0].request.sessionId, exec.agent.session.id)
    assert.equal(calls[0].signal, exec.signal)
  })

  test(`${id} fails closed without an active caller`, async () => {
    const { tools, calls } = fixture()
    for (const exec of [{}, { agent: {} }, { agent: { session: { id: '' } } }]) {
      await assert.rejects(tools[id].execute(args, exec), /active agent session/i)
    }
    assert.deepEqual(calls, [])
  })

  test(`${id} rejects a response from a different session`, async () => {
    const { tools, exec, calls, replies } = fixture({ returnedId: 'other' })
    // Keep trace target metadata valid to test the independent header check.
    replies.traceEvent.target.sessionId = exec.agent.session.id
    await assert.rejects(tools[id].execute(args, exec), /session isolation violation/i)
    assert.equal(calls[0].request.sessionId, exec.agent.session.id)
  })

  test(`${id} rejects a session override even when invoked outside schema validation`, async () => {
    const { tools, exec, calls } = fixture()
    await assert.rejects(tools[id].execute({ ...args, session_id: 'other' }, exec), /argument/i)
    assert.deepEqual(calls, [])
  })

  test(`${id} handles an aborted call without exposing the abort reason`, async () => {
    const { tools, exec, calls } = fixture()
    exec.signal = AbortSignal.abort(new Error('private reason'))
    await assert.rejects(tools[id].execute(args, exec), error => {
      assert.equal(error.name, 'AbortError')
      assert.doesNotMatch(error.message, /private reason/)
      return true
    })
    assert.deepEqual(calls, [])
  })
}

test('search caps the upper bound before this step and preserves narrower inclusive ranges', async () => {
  const { search, calls } = fixture({ step: 12 })
  await search({ query: '  needle  ' })
  await search({ seq_from: 0, seq_to: 50 })
  await search({ seq_from: 6, seq_to: 6 })
  assert.equal(calls[0].request.query, 'needle')
  assert.deepEqual(calls.map(call => call.request.seq), [{ to: 11 }, { from: 0, to: 11 }, { from: 6, to: 6 }])
})

test('search skips the backend when the boundary excludes all requested events', async () => {
  for (const [step, args] of [[0, {}], [8, { seq_from: 8 }], [8, { seq_from: 9, seq_to: 20 }]]) {
    const { calls, search } = fixture({ step })
    assert.match(await search(args), /no earlier .*matches/i)
    assert.deepEqual(calls, [])
  }
})

test('search rejects empty or malformed queries and invalid sequence ranges', async () => {
  const { calls, search } = fixture()
  for (const query of ['   ', 3, 'bad\0query']) await assert.rejects(search({ query }), /query/i)
  for (const args of [{ seq_from: -1 }, { seq_to: 0.5 }, { seq_from: 5, seq_to: 4 }]) {
    await assert.rejects(search(args), /seq_from|seq_to/)
  }
  assert.deepEqual(calls, [])
})

test('search honors indexedFields, ignores unindexed fields, and applies the backend limit', async () => {
  const { calls, search } = fixture({ caps: { indexedFields: ['prompt', 'thinking'], maxLimit: 3 } })
  await search({ fields: ['prompt', 'response', 'prompt', 'thinking'] })
  assert.deepEqual(calls[0].request.fields, ['prompt', 'thinking'])
  assert.equal(calls[0].request.limit, 3)
})

test('search uses fields on providers that omit indexedFields', async () => {
  const { calls, search } = fixture({ caps: { indexedFields: undefined, fields: ['tool-result'] } })
  await search({ fields: ['tool-call', 'tool-result'] })
  assert.deepEqual(calls[0].request.fields, ['tool-result'])
})

test('search rejects unknown, empty and wholly unindexed field selections', async () => {
  const { calls, search } = fixture({ caps: { indexedFields: ['prompt'] } })
  await assert.rejects(search({ fields: ['prompt', 'bogus'] }), /field/i)
  await assert.rejects(search({ fields: [] }), /fields/i)
  await assert.rejects(search({ fields: ['response', 'thinking'] }), /indexed/i)
  assert.deepEqual(calls, [])
})

test('search converts timezone-qualified bounds to inclusive Unix milliseconds', async () => {
  const { calls, search } = fixture()
  await search({ time_from: '2026-05-01T08:00+08:00', time_to: '2026-05-01T00:01:00.125Z' })
  await search({ time_from: '2026-04-30T19:00:00.0001-05:00' })
  await search({ time_to: '2026-05-01T00:00:00.0009Z' })
  assert.deepEqual(calls.map(call => call.request.time), [
    { from: timestamp, to: timestamp + 60_125 }, { from: timestamp + 1 }, { to: timestamp },
  ])
})

test('search rejects timezone-free, impossible and reversed time bounds before querying', async () => {
  const { calls, search } = fixture()
  for (const key of ['time_from', 'time_to']) {
    for (const value of ['2026-05-01T00:00:00', '2026-02-30T00:00:00Z', '2026-05-01T00:00:00+25:00']) {
      await assert.rejects(search({ [key]: value }), new RegExp(key))
    }
  }
  await assert.rejects(search({ time_from: '2026-05-01T00:00:00Z', time_to: '2026-05-01T01:00:00+02:00' }), /time_from.*time_to/)
  assert.deepEqual(calls, [])
})

test('search reports unavailable and disabled providers without attempting a query', async () => {
  const missing = fixture()
  delete missing.ctx.sessionSearch
  await assert.rejects(missing.search(), /unavailable|not mounted/i)
  const disabled = fixture({ caps: { enabled: false } })
  await assert.rejects(disabled.search(), /disabled|unavailable/i)
  assert.deepEqual(disabled.calls, [])
})

test('search formats event and title hits and discloses both cap and incomplete index', async () => {
  const { replies, search } = fixture()
  Object.assign(replies.searchSession, {
    hasMore: true, complete: false,
    items: [
      { seq: 0, field: 'prompt', time: timestamp, snippet: 'needle event', highlights: [] },
      { seq: null, field: 'title', time: timestamp, snippet: 'needle title', highlights: [] },
    ],
  })
  const value = await search()
  assert.match(value, /matches.*2/i)
  assert.match(value, /seq 0.*prompt.*2026-05-01T00:00:00\.000Z\s+.*needle event/)
  assert.match(value, /title.*2026-05-01T00:00:00\.000Z\s+.*needle title/)
  assert.match(value, /cap reached/i)
  assert.match(value, /matches may be missing/i)
})

test('empty search results distinguish complete and partial indexing', async () => {
  const { search, replies } = fixture()
  const empty = await search()
  assert.match(empty, /no earlier .*matches/i)
  assert.doesNotMatch(empty, /missing|cap reached/i)
  replies.searchSession.complete = false
  const partial = await search()
  assert.match(partial, /no earlier .*matches/i)
  assert.match(partial, /matches may be missing/i)
})

test('search reads the caller title through the Host and rejects a foreign title', async () => {
  const { ctx, search, exec } = fixture()
  const service = ctx.sessionSearch
  delete ctx.sessionSearch
  ctx.get = key => key === 'sessionSearch' ? service : undefined
  let titleCall
  ctx.sessionQuery.readTitle = async (id, signal) => {
    titleCall = { id, signal }
    return { title: 'A sample title' }
  }
  assert.match(await search(), /A sample title/)
  assert.equal(titleCall.id, exec.agent.session.id)
  assert.equal(titleCall.signal, exec.signal)
  ctx.sessionQuery.readTitle = async () => ({ session: { id: 'other' }, title: 'foreign' })
  await assert.rejects(search(), /session isolation violation/i)
})

test('search filters out-of-range hits and caps output even when a provider disregards limits', async () => {
  const { replies, search } = fixture({ step: 10, config: { defaultEnabled: true, maxSearchResults: 1 } })
  replies.searchSession.items = [5, 10, 9, 8].map(seq => ({
    seq, field: 'prompt', time: timestamp, snippet: `result-${seq}`, highlights: [],
  }))
  const value = await search({ seq_from: 6 })
  assert.match(value, /result-9/)
  assert.doesNotMatch(value, /result-(5|10|8)/)
  assert.match(value, /cap reached/i)
})

test('read and trace reject negative, fractional and unsafe sequence or window values', async () => {
  const { tools, exec, calls } = fixture()
  for (const [id, keys] of [[READ, ['seq', 'before', 'after']], [TRACE, ['seq']]]) {
    for (const key of keys) {
      for (const value of [-1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
        await assert.rejects(tools[id].execute({ seq: 8, [key]: value }, exec), new RegExp(key))
      }
    }
  }
  assert.deepEqual(calls, [])
})

test('read prints the exact JSON target and separates earlier and later semantic summaries', async () => {
  const { tools, exec, calls, replies } = fixture()
  const window = replies.readEvent
  const toolCall = { id: 'call-1', name: 'lookup', arguments: '{"topic":"history"}' }
  window.events = [
    event(5, 'user/message', { content: [
      text('user question'),
      { type: 'image', attachment: { attachmentId: 'img', name: 'plot.png', mediaType: 'image/png', width: 8, height: 8, bytes: 42 } },
      { type: 'file', attachment: { attachmentId: 'doc', name: 'notes.md', bytes: 80 } },
    ] }),
    event(6, 'assistant/message', { message: { content: [
      { type: 'reasoning', text: 'private reasoning' }, text('assistant answer'), { type: 'tool-call', ...toolCall },
    ] } }),
    event(7, 'tool/call', toolCall),
    window.target,
    event(9, 'tool/result', { message: { content: [text('lookup result')] } }),
    event(10, 'compaction/summary', { summary: [text('compact recap')], shadowedSeqs: [5, 6, 7] }),
    event(11, 'user/message', { content: [text('x'.repeat(600) + 'hidden tail')] }),
  ]
  const value = await tools[READ].execute({ seq: 8, before: 3, after: 3 }, exec)
  assert.deepEqual(calls[0].request, { sessionId: 'caller', seq: 8, before: 3, after: 3 })
  const [target, before, after] = value.split(/\n(?:Before|After):\n/)
  assert.match(value, /Before:[\s\S]*After:/)
  assert.deepEqual(JSON.parse(target.match(/```json\n([\s\S]*?)\n```/)[1]), window.target)
  assert.match(before, /seq 5.*user\/message.*2026-05-01/)
  assert.match(before, /user question[\s\S]*image.*plot\.png[\s\S]*file.*notes\.md/)
  assert.match(before, /assistant answer[\s\S]*tool-call lookup/)
  assert.match(before, /seq 7.*tool\/call[\s\S]*lookup[\s\S]*history/)
  assert.doesNotMatch(before + after, /private reasoning|target body/)
  assert.match(after, /lookup result[\s\S]*compaction\/summary[\s\S]*compact recap/)
  assert.match(after, /x{600}\.\.\. \(11 more chars\)/)
  assert.doesNotMatch(after, /hidden tail/)
})

test('read accepts zero sequence and window sizes without empty neighbor headings', async () => {
  const { tools, replies, exec, calls } = fixture()
  replies.readEvent.target.seq = 0
  const result = await tools[READ].execute({ seq: 0, before: 0, after: 0 }, exec)
  assert.deepEqual(calls[0].request, { sessionId: 'caller', seq: 0, before: 0, after: 0 })
  assert.match(result, /Target event seq 0/)
  assert.doesNotMatch(result, /Before:|After:/)
})

test('trace distinguishes replacements, replaced events, sources and derived events', async () => {
  const { tools, exec, replies, calls } = fixture()
  replies.traceEvent.target.surface = 'shadowed'
  Object.assign(replies.traceEvent, {
    replacedBy: 12, replacementChain: [12, 18], replacedEventSeqs: [2, 3],
    sourceEventSeqs: [0, 4, 7], derivedEventSeqs: [9, 10],
  })
  const result = await tools[TRACE].execute({ seq: 8 }, exec)
  assert.deepEqual(calls[0].request, { sessionId: 'caller', seq: 8 })
  assert.match(result, /seq 8.*user\/message.*shadowed.*2026-05-01/)
  assert.match(result, /Replaced by: 12$/m)
  assert.match(result, /Replacement chain: 12, 18$/m)
  assert.match(result, /Events replaced by target: 2, 3$/m)
  assert.match(result, /sources: 0, 4, 7$/m)
  assert.match(result, /derived events: 9, 10$/m)
})

test('trace shows none for a null replacement and empty relationships', async () => {
  const { tools, exec, replies } = fixture()
  replies.traceEvent.replacedBy = null
  const value = await tools[TRACE].execute({ seq: 8 }, exec)
  assert.match(value, /Replaced by: none$/m)
  assert.equal(value.match(/: none$/gm)?.length, 5)
})

test('a matching session header cannot authorize foreign hits, neighbors or trace records', async () => {
  const { tools, replies, exec, search } = fixture()
  replies.searchSession.items.push({ sessionId: 'other', seq: 3, field: 'prompt', snippet: 'foreign' })
  replies.readEvent.events.push({ sessionId: 'other', ...event(9, 'user/message', { content: [text('foreign')] }) })
  replies.traceEvent.target.sessionId = 'other'
  await assert.rejects(search(), /session isolation violation/i)
  await assert.rejects(tools[READ].execute({ seq: 8, after: 1 }, exec), /session isolation violation/i)
  await assert.rejects(tools[TRACE].execute({ seq: 8 }, exec), /session isolation violation/i)
})

test('read and trace reject a different target sequence even within the caller session', async () => {
  const { tools, exec } = fixture()
  for (const id of [READ, TRACE]) {
    await assert.rejects(tools[id].execute({ seq: 7 }, exec), { code: 'SESSION_QUERY_EVENT_NOT_FOUND' })
  }
})

test('provider errors are sanitized while preserving recognized error codes', async () => {
  const { tools, exec, ctx, search } = fixture()
  ctx.sessionSearch.searchSession = async () => { throw new Error('private provider path') }
  ctx.sessionQuery.readEvent = async () => {
    throw Object.assign(new Error('private provider path'), { code: 'SESSION_QUERY_INVALID_WINDOW' })
  }
  await assert.rejects(search(), { code: 'SESSION_QUERY_TOOL_FAILED', message: /^(?!.*private).*failed/i })
  await assert.rejects(tools[READ].execute({ seq: 8, before: 101 }, exec), {
    code: 'SESSION_QUERY_INVALID_WINDOW', message: /^(?!.*private).*window/i,
  })
})

const endpoint = '/api/self-session-query.state'

async function hostFixture(t, config) {
  const directory = await mkdtemp(join(tmpdir(), 'self-session-query-'))
  let current
  async function restart(settings) {
    await current?.close()
    current = await mountHost(directory, settings)
    return current
  }
  t.after(async () => {
    try {
      await current?.close()
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })
  return { ...await restart(config), restart }
}

async function mountHost(directory, config = {}) {
  const ctx = new Context()
  const json = new JsonStorageBackend(directory)
  const backend = new BackendRegistry()
  backend.register('json', json)
  ctx.provide('storage', { backend })
  ctx.provide('storage.backend.json', json)
  ctx.provide('systemPrompt', { tools() {} })
  ctx.provide('sessionQuery', {})
  const agents = []
  ctx.provide('agents', { list: () => agents })
  let route
  ctx.provide('connection', { fetch: {
    register(entry) {
      assert.equal(route, undefined)
      route = entry
      return () => { route = undefined }
    },
  } })
  await ctx.plugin(ToolsService)
  const scope = ctx.plugin(plugin, config)
  const close = async () => {
    await scope.dispose()
    assert.equal(route, undefined)
    await ctx.fiber.dispose()
    await json.close()
  }
  await scope
  assert.equal(route?.path, endpoint)
  assert.deepEqual([...route.methods].sort(), ['GET', 'POST'])
  assert.equal(route.requestBody, 'buffered')

  async function request(query, body, status = 200) {
    const options = body === undefined ? {} : {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    }
    const response = await route.fetch(new Request(`http://localhost${endpoint}${query}`, options))
    assert.equal(response.status, status, `${query} ${options.body ?? ''}`)
    assert.equal(response.headers.get('cache-control'), 'no-store')
    return response.json()
  }
  const get = sessionId => request(`?sessionId=${encodeURIComponent(sessionId)}`)
  const set = (sessionId, enabled) => request('', { sessionId, enabled })
  return { ctx, agents, scope, json, request, get, set, close }
}

test('Host state is off by default and persists explicit choices across fresh JSON backends', async t => {
  const first = await hostFixture(t)
  assert.deepEqual(await first.get('A'), { sessionId: 'A', enabled: false, defaultEnabled: false })
  assert.equal((await first.set('A', true)).enabled, true)
  assert.equal((await first.set('B', false)).enabled, false)
  const second = await first.restart()
  assert.equal((await second.get('A')).enabled, true)
  assert.equal((await second.get('B')).enabled, false)

  // Changing the default exposes a missing explicit OFF record even if OFF was the original default.
  const third = await first.restart({ defaultEnabled: true })
  assert.equal((await third.get('B')).enabled, false)
  assert.deepEqual(await third.get('C'), { sessionId: 'C', enabled: true, defaultEnabled: true })
})

test('a failed KV write leaves the last confirmed session state intact', async t => {
  const { json, set, get, request, restart } = await hostFixture(t)
  await set('A', true)
  await json.close()
  const response = await request('', { sessionId: 'A', enabled: false }, 500)
  assert.equal(response.error, 'failed to save session toggle')
  assert.equal((await get('A')).enabled, true)
  const fresh = await restart()
  assert.equal((await fresh.get('A')).enabled, true)
})

test('invalid state requests are rejected without changing the saved toggle', async t => {
  const { get, set, request } = await hostFixture(t)
  await set('A', true)
  for (const query of ['', '?sessionId=', '?sessionId=%20', '?sessionId=A&sessionId=B', '?sessionId=A&extra=x']) {
    await request(query, undefined, 400)
  }
  for (const body of [
    '{', null, [], {}, { enabled: false }, { sessionId: 'A' },
    { sessionId: 'A', enabled: false, extra: 1 },
    ...['', ' ', null, 0, false, {}].map(sessionId => ({ sessionId, enabled: false })),
    ...[null, 0, 1, 'false', [], {}].map(enabled => ({ sessionId: 'A', enabled })),
  ]) {
    await request('', body, 400)
  }
  assert.equal((await get('A')).enabled, true)
})

test('tool restrictions follow each live session and are lifted on plugin disposal', async t => {
  const { ctx, scope, agents, get, set } = await hostFixture(t, { defaultEnabled: false })
  function createAgent(id) {
    const agent = { session: { id } }
    agent.ctx = createScope(ctx, agent).ctx
    agents.push(agent)
    ctx.emit('agent/created', { agent })
    return agent
  }
  await get('A')
  const a = createAgent('A')
  const b = createAgent('B')
  const names = [SEARCH, READ, TRACE]
  const definitions = names.map(id => ctx.tools.getRegistration(id))
  const visible = agent => names.filter(id => ctx.tools.getRegistration(id, agent))
  assert.deepEqual(visible(a), [])
  assert.deepEqual(visible(b), [])
  await set('A', true)
  assert.deepEqual(visible(a), names)
  assert.deepEqual(visible(b), [])
  await set('A', false)
  assert.deepEqual(visible(a), [])
  assert.deepEqual(visible(b), [])
  // A call queued while the tool was visible must still honor the subsequent opt-out.
  await assert.rejects(definitions[1].execute({ seq: 8 }, { agent: a }), { code: 'SESSION_QUERY_TOOL_DISABLED' })
  await scope.dispose()
  // Re-register the names while both agents are still alive to expose leftover deny filters.
  for (const definition of definitions) ctx.tools.register(definition)
  assert.deepEqual(visible(a), names)
  assert.deepEqual(visible(b), names)
})

const asset = path => readFile(new URL(`../${path}`, import.meta.url), 'utf8')

async function mountClient() {
  const requests = []
  const styles = new Set()
  const listeners = new Map()
  const failures = []
  const disposers = []
  const slots = []
  let module, messages, unsubscribe, snapshot
  const React = {
    createElement: (type, props, ...children) => ({ type, props, children }),
    useCallback: fn => fn,
    useSyncExternalStore(subscribe, read) {
      if (!unsubscribe) {
        snapshot = read()
        unsubscribe = subscribe(() => { snapshot = read() })
      }
      return snapshot
    },
  }
  runInNewContext(await asset('client.js'), {
    window: { __ModuleLoader__: { load(entry) { module = entry } } },
    AbortController,
    document: {
      createElement(tag) {
        assert.equal(tag, 'style')
        return { setAttribute() {}, remove() { styles.delete(this) } }
      },
      head: { appendChild: style => styles.add(style) },
    },
    fetch(url, options = {}) {
      const { promise, resolve } = Promise.withResolvers()
      requests.push({
        url, method: options.method ?? 'GET', body: options.body, signal: options.signal,
        async respond(data, status = 200) {
          resolve(Response.json(data, { status }))
          await nextTurn()
        },
      })
      return promise
    },
  }, { filename: 'client.js' })
  assert.equal(module.id, '@imlyzh/dsh-self-session-query')
  const client = module.factory(id => {
    assert.equal(id, 'react')
    return React
  })
  const options = 'conversation.input.model.options'
  client.apply({
    effect(setup) { disposers.push(setup()) },
    on(event, listener) {
      listeners.set(event, listener)
      disposers.push(() => listeners.delete(event))
    },
    locale: { register(namespace, resources) {
      messages = resources.en
      return () => { messages = undefined }
    } },
    slots: {
      inject(slot, register) { assert.equal(slot, options); register() },
      register(entry, component) { slots.push({ name: entry.name, component }) },
    },
  })
  assert.deepEqual(slots.map(slot => slot.name), [options])
  assert.equal(styles.size, 1)
  const sessionId = 'A & B'
  function render(locked = false) {
    const row = slots[0].component({
      sessionId, locked, t: (key, args) => messages[key].replace('{message}', args?.message ?? ''),
      reportFailure: message => failures.push(message),
      openPane: () => assert.fail('The switch must operate directly in the model menu'),
    })
    const button = row.children.find(child => child?.props?.role === 'switch')
    assert.equal(button?.type, 'button')
    assert.equal(button.props.type, 'button')
    assert.match(button.props['aria-label'], /\S/)
    return button.props
  }
  function dispose() {
    unsubscribe?.()
    for (const cleanup of disposers.reverse()) cleanup()
    assert.equal(styles.size, 0)
    assert.equal(listeners.size, 0)
    assert.equal(messages, undefined)
  }
  return { render, sessionId, requests, failures, listeners, dispose }
}

test('Client model options switch saves directly and keeps the confirmed value after a failed POST', async () => {
  const { render, sessionId, requests, failures, dispose } = await mountClient()
  assert.equal(render().disabled, true)
  assert.equal(requests[0].method, 'GET')
  assert.equal(requests[0].url, 'api/self-session-query.state?sessionId=A%20%26%20B')
  await requests[0].respond({ sessionId, enabled: false })
  assert.equal(render()['aria-checked'], false)
  assert.equal(render(true).disabled, true)
  const button = render()
  assert.equal(button.disabled, false)
  button.onClick()
  assert.equal(render().disabled, true)
  assert.equal(requests[1].method, 'POST')
  assert.equal(requests[1].url, 'api/self-session-query.state')
  assert.deepEqual(JSON.parse(requests[1].body), { sessionId, enabled: true })
  await requests[1].respond({ sessionId, enabled: true })
  assert.equal(render()['aria-checked'], true)
  assert.deepEqual(failures, [])
  render().onClick()
  assert.deepEqual(JSON.parse(requests[2].body), { sessionId, enabled: false })
  await requests[2].respond({ error: 'save failed' }, 500)
  assert.equal(failures.length, 1)
  assert.match(failures[0], /save failed/)
  assert.equal(render()['aria-checked'], true)
  assert.equal(render().disabled, false)
  assert.equal(requests.length, 3)
  dispose()
})

test('Client refuses to enable a switch using another session’s state', async () => {
  const { render, requests, dispose } = await mountClient()
  render()
  await requests[0].respond({ sessionId: 'other', enabled: true })
  assert.equal(render()['aria-checked'], false)
  assert.equal(render().disabled, true)
  render().onClick()
  assert.equal(requests.length, 1)
  dispose()
})

test('Client resets discard stale responses and disposal removes styles, listeners and pending requests', async () => {
  const { render, sessionId, requests, listeners, dispose } = await mountClient()
  render()
  listeners.get('connection/reset')()
  assert.equal(requests[0].signal.aborted, true)
  await requests[1].respond({ sessionId, enabled: true })
  await requests[0].respond({ sessionId, enabled: false })
  assert.equal(render()['aria-checked'], true)
  render().onClick()
  dispose()
  assert.equal(requests[2].signal.aborted, true)
})

test('manifest ships Host and web Client entries, patch, locale resources, guides and icon', async () => {
  const pkg = JSON.parse(await asset('package.json'))
  assert.equal(pkg.name, '@imlyzh/dsh-self-session-query')
  assert.equal(pkg.type, 'module')
  assert.equal(pkg.engines.dsh, '^0.4.0-rc.1')
  assert.equal(pkg.exports['.'], './index.js')
  assert.equal(pkg.exports['./client'], './client.js')
  assert.equal(pkg.dsh.client.platform, 'web')
  assert.deepEqual(pkg.dsh.client.inject, [
    '@deepseek-ai/dsh-client-locale', '@deepseek-ai/dsh-client-connection',
    '@deepseek-ai/dsh-client-ui-conversation', '@deepseek-ai/dsh-client-ui-model-selection',
  ])
  assert.equal(pkg.exports['./package.json'], './package.json')
  assert.equal(pkg.exports['./locale/*.json'], './locale/*.json')
  assert.equal(pkg.exports['./icon'], './icon.svg')
  assert.equal(pkg.icon, './icon.svg')
  assert.equal(pkg.dsh.bundle.patch, './cordis.patch.yml')
  for (const file of ['index.js', 'client.js', 'cordis.patch.yml', 'locale/*.json', 'docs', 'icon.svg']) {
    assert.ok(pkg.files.includes(file), `Missing ${file} from package files`)
  }
})

test('Cordis patch inserts the plugin with working default config', async () => {
  const patch = parse(await asset('cordis.patch.yml'))
  assert.deepEqual(patch, [{ insert: [{
    id: 'self-session-query', name: '@imlyzh/dsh-self-session-query',
    config: { defaultEnabled: false, maxSearchResults: 50, searchTimeoutMs: 30_000 },
  }] }])
  assert.equal(fixture({ config: patch[0].insert[0].config }).tools[SEARCH].timeoutMs, 30_000)
})

for (const [locale, guide] of [['en', 'docs/DETAIL.md'], ['zh', 'docs/DETAIL.zh.md']]) {
  test(`${locale} metadata resolves to a packaged Markdown guide for all three tools`, async () => {
    const { meta } = JSON.parse(await asset(`locale/${locale}.json`))
    assert.match(meta.title, /\S/)
    assert.match(meta.description, /\S/)
    assert.equal(meta.detail, guide)
    const markdown = await asset(guide)
    assert.ok(Buffer.byteLength(markdown) <= 1024 * 1024)
    for (const id of [SEARCH, READ, TRACE]) assert.ok(markdown.includes(id), `Missing ${id} in ${guide}`)
  })
}

test('icon is a 36-unit SVG within the Host size limit and contains no scripts, styles or text', async () => {
  const svg = await asset('icon.svg')
  assert.ok(Buffer.byteLength(svg) <= 256 * 1024)
  assert.match(svg, /<svg\b[^>]*\bviewBox=["']0 0 36 36["']/)
  for (const dimension of ['width', 'height']) {
    assert.match(svg, new RegExp(`<svg\\b[^>]*\\b${dimension}=["']36["']`))
  }
  assert.match(svg, /<\/svg>\s*$/)
  assert.doesNotMatch(svg, /<(?:script|style|text)\b|\s(?:style|on\w+)\s*=|javascript:/i)
})
