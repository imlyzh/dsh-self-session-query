/**
 * Self-only session history search, event read, and replacement-chain trace.
 * Strictly isolated to the active agent session: no session_id parameter is
 * exposed and every service call is pinned to exec.agent.session.id.
 */

export const name = 'self-session-query'
export const inject = ['tools', 'sessionQuery', 'agents']

const DEFAULT_MAX_SEARCH_RESULTS = 50
const DEFAULT_SEARCH_TIMEOUT_MS = 30_000
const MAX_TIMEOUT_MS = 2_147_483_647
const ALLOWED_SEARCH_FIELDS = ['title', 'prompt', 'response', 'thinking', 'tool-call', 'tool-result']
const ALLOWED_CONFIG_KEYS = new Set(['defaultEnabled', 'maxSearchResults', 'searchTimeoutMs'])
const TOOL_NAMES = ['current_session_search', 'current_session_event_read', 'current_session_event_trace']
const INCOMPLETE_NOTE = 'The search index covers only part of this session history. Some matches may be missing.'
const ISO_WITH_TZ_RE = /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?(Z|[+-]\d{2}:\d{2})$/u

const TEXT_OUTPUT = {
  schema: { type: 'string' },
  render: (_args, value) => [{ type: 'text', text: String(value) }],
}

function resolveConfig(rawConfig) {
  const config = rawConfig ?? {}
  if (typeof config !== 'object' || Array.isArray(config)) {
    throw new TypeError('self-session-query: config must be a plain object')
  }
  for (const key of Object.keys(config)) {
    if (!ALLOWED_CONFIG_KEYS.has(key)) {
      throw new TypeError(`self-session-query: unknown config key "${key}"`)
    }
  }
  const defaultEnabled = Object.hasOwn(config, 'defaultEnabled') ? config.defaultEnabled : false
  if (typeof defaultEnabled !== 'boolean') {
    throw new TypeError('self-session-query: defaultEnabled must be a boolean')
  }
  const maxSearchResults = config.maxSearchResults ?? DEFAULT_MAX_SEARCH_RESULTS
  if (!Number.isSafeInteger(maxSearchResults) || maxSearchResults < 1) {
    throw new TypeError('self-session-query: maxSearchResults must be a positive integer')
  }
  const searchTimeoutMs = config.searchTimeoutMs ?? DEFAULT_SEARCH_TIMEOUT_MS
  if (!Number.isSafeInteger(searchTimeoutMs) || searchTimeoutMs < 1 || searchTimeoutMs > MAX_TIMEOUT_MS) {
    throw new TypeError(`self-session-query: searchTimeoutMs must be an integer between 1 and ${MAX_TIMEOUT_MS}`)
  }
  return { defaultEnabled, maxSearchResults, searchTimeoutMs }
}

function validSessionId(id) {
  return typeof id === 'string' && id.length > 0 && id.length <= 256
    && id === id.trim() && !/\p{Cc}/u.test(id)
}

function stateResponse(body, status = 200) {
  return Response.json(body, { status, headers: { 'cache-control': 'no-store' } })
}

function setupSessionState(ctx, { defaultEnabled }) {
  const sessionOverrides = new Map()
  const restrictions = new Map()
  let storage
  let writes = Promise.resolve()

  function isSessionEnabled(sessionId) {
    // A saved opt-out must hold even while a default-on host is starting up.
    if (storage && !storage.loaded) return false
    return sessionOverrides.get(sessionId) ?? defaultEnabled
  }

  function cleanupAgent(agent) {
    const dispose = restrictions.get(agent)
    restrictions.delete(agent)
    return dispose?.()
  }

  function syncAgent(agent) {
    if (isSessionEnabled(agent.session.id)) return cleanupAgent(agent)
    if (restrictions.has(agent) || typeof agent.ctx?.effect !== 'function') return
    // A bare Cordis agent scope may not itself declare the tools injection.
    const tools = typeof agent.ctx.get === 'function' ? agent.ctx.get('tools') : agent.ctx.tools
    if (typeof tools?.restrict !== 'function') return
    const dispose = agent.ctx.effect(() => tools.restrict({ deny: TOOL_NAMES }),
      'self-session-query: session disabled')
    restrictions.set(agent, dispose)
  }

  function syncSessionAgents(sessionId) {
    for (const agent of ctx.agents.list?.() ?? []) {
      if (sessionId === undefined || agent.session.id === sessionId) syncAgent(agent)
    }
  }

  ctx.effect?.(() => {
    ctx.on?.('agent/created', ({ agent }) => syncAgent(agent))
    ctx.on?.('agent/disposed', ({ agent }) => cleanupAgent(agent))
    syncSessionAgents()
    return () => Promise.all([...restrictions.keys()].map(cleanupAgent))
  }, 'self-session-query: agent restrictions')

  ctx.inject?.(['storage', 'storage.backend.json'], scope => {
    const kv = scope['storage.backend.json']?.kv ?? scope.storage?.backend?.get('json')?.kv
    if (!kv) return
    scope.effect(() => {
      const store = { loaded: false }
      storage = store
      syncSessionAgents()
      store.ready = (async () => {
        store.unit = await kv.open({
          name: 'self_session_query', version: 1, tables: ['sessions'], hasGlobal: false,
        })
        const { tables } = await store.unit.loadAll()
        if (storage !== store) return
        for (const [id, record] of Object.entries(tables.sessions)) {
          if (validSessionId(id) && typeof record?.enabled === 'boolean') {
            sessionOverrides.set(id, record.enabled)
          }
        }
        store.loaded = true
        syncSessionAgents()
      })().catch(() => {
        // Missing storage permits an in-memory host. A broken store must fail closed.
        store.loaded = false
      })
      return async () => {
        storage = undefined
        await store.ready
        await writes
        await store.unit?.close()
      }
    }, 'self-session-query: session storage')
  })

  async function handleStateRequest(request) {
    let sessionId, enabled
    const save = request.method === 'POST'
    if (save) {
      let body
      try {
        body = await request.json()
      } catch {
        return stateResponse({ error: 'invalid JSON' }, 400)
      }
      if (!body || typeof body !== 'object' || Array.isArray(body)
          || Object.keys(body).some(key => key !== 'sessionId' && key !== 'enabled')
          || typeof body.enabled !== 'boolean') {
        return stateResponse({ error: 'expected sessionId and boolean enabled' }, 400)
      }
      sessionId = body.sessionId
      enabled = body.enabled
    } else {
      const params = new URL(request.url).searchParams
      if (params.size === 1) sessionId = params.get('sessionId')
    }
    if (!validSessionId(sessionId)) return stateResponse({ error: 'invalid sessionId' }, 400)

    const store = storage
    await store?.ready
    if (store !== storage || (store && !store.loaded)) {
      return stateResponse({ error: save ? 'failed to save session toggle' : 'failed to load session toggle' }, 500)
    }
    if (save) {
      // Commit in write order and publish only after durability, including on retries.
      const operation = writes.then(async () => {
        await store?.unit.putRecord('sessions', sessionId, { enabled })
        sessionOverrides.set(sessionId, enabled)
        syncSessionAgents(sessionId)
      })
      writes = operation.catch(() => {})
      try {
        await operation
      } catch {
        return stateResponse({ error: 'failed to save session toggle' }, 500)
      }
    } else {
      enabled = isSessionEnabled(sessionId)
    }
    return stateResponse({ sessionId, enabled, defaultEnabled })
  }

  ctx.inject?.(['connection'], scope => {
    scope.effect(() => scope.connection.fetch.register({
      path: '/api/self-session-query.state', methods: ['GET', 'POST'],
      requestBody: 'buffered', fetch: handleStateRequest,
    }), 'self-session-query: state route')
  })
  return isSessionEnabled
}

// Never interpolate provider messages, stacks, abort reasons, or supplied keys into errors.
const FAILURE_MESSAGES = {
  SESSION_QUERY_ABORTED: 'session query was cancelled',
  SESSION_QUERY_CORRUPT_SESSION: 'session event history is corrupt',
  SESSION_QUERY_EVENT_NOT_FOUND: 'session event was not found',
  SESSION_QUERY_INDEX_FAILED: 'session search index is unavailable',
  SESSION_QUERY_INVALID_CURSOR: 'session search continuation is invalid',
  SESSION_QUERY_INVALID_FILTER: 'session query filters were rejected',
  SESSION_QUERY_INVALID_LIMIT: 'session query result limit was rejected',
  SESSION_QUERY_INVALID_QUERY: 'session query was rejected',
  SESSION_QUERY_INVALID_LINEAGE: 'session lineage is invalid',
  SESSION_QUERY_INVALID_SURFACE: 'session event history is invalid',
  SESSION_QUERY_INVALID_WINDOW: 'session event window is invalid. Reduce before and after to fit readWindowMax.',
  SESSION_QUERY_PERSISTENCE_FAILED: 'session history storage is unavailable',
  SESSION_QUERY_SEARCH_DISABLED: 'session search is disabled in this deployment',
  SESSION_QUERY_SESSION_NOT_FOUND: 'session was not found',
  SESSION_QUERY_STALE_CURSOR: 'session history changed while paging. Retry the complete search call.',
  SESSION_SEARCH_ABORTED: 'session search was cancelled',
  SESSION_SEARCH_DISABLED: 'session search is unavailable in this deployment',
  SESSION_SEARCH_INDEX_FAILED: 'session search index is unavailable',
  SESSION_SEARCH_INVALID_FILTER: 'session search filters were rejected',
  SESSION_SEARCH_INVALID_LIMIT: 'session search result limit was rejected',
  SESSION_SEARCH_INVALID_QUERY: 'session search query was rejected',
  SESSION_SEARCH_SESSION_NOT_FOUND: 'session was not found in the search index',
  SESSION_QUERY_TOOL_DISABLED: 'current-session query is disabled for this session',
  SESSION_QUERY_TOOL_FAILED: 'session query operation failed',
  SESSION_QUERY_TOOL_UNAUTHORIZED: 'Session isolation violation: result did not match the caller session',
}

class ToolError extends Error {
  constructor(code, message = FAILURE_MESSAGES[code]) {
    super(message)
    this.code = code
    if (code.endsWith('_ABORTED')) this.name = 'AbortError'
  }
}

function sanitize(error, signal, search) {
  const abortCode = search ? 'SESSION_SEARCH_ABORTED' : 'SESSION_QUERY_ABORTED'
  if (signal?.aborted) return new ToolError(abortCode)
  try {
    if (error instanceof ToolError) return error
    if (error?.name === 'AbortError' || error?.code === 'ABORT_ERR') return new ToolError(abortCode)
    const code = error?.code
    if (code === 'SESSION_SEARCH_CLOSED' || code === 'SESSION_SEARCH_SOURCE_UNAVAILABLE') {
      return new ToolError('SESSION_SEARCH_DISABLED')
    }
    if (typeof code === 'string' && Object.hasOwn(FAILURE_MESSAGES, code)) return new ToolError(code)
  } catch {
    // Even a provider error with throwing getters must stay behind the boundary.
  }
  return new ToolError('SESSION_QUERY_TOOL_FAILED')
}

function invalid(message, code = 'SESSION_QUERY_INVALID_FILTER') {
  throw new ToolError(code, message)
}

function checkedArgs(args, properties) {
  if (!args || typeof args !== 'object' || Array.isArray(args)
      || ![Object.prototype, null].includes(Object.getPrototypeOf(args))) {
    invalid('Tool arguments must be a plain object')
  }
  const values = Object.create(null)
  for (const key of Reflect.ownKeys(args)) {
    if (!Object.hasOwn(properties, key)) invalid('Unexpected argument for this tool')
    const descriptor = Object.getOwnPropertyDescriptor(args, key)
    if (!descriptor?.enumerable || !Object.hasOwn(descriptor, 'value')) invalid('Invalid tool argument')
    values[key] = descriptor.value
  }
  return values
}

function checkSession(id, caller) {
  if (id !== caller.id) throw new ToolError('SESSION_QUERY_TOOL_UNAUTHORIZED')
}

function checkRecord(record, caller) {
  if (record?.sessionId !== undefined) checkSession(record.sessionId, caller)
  if (record?.session !== undefined) checkSession(record.session?.id, caller)
}

function register(ctx, isSessionEnabled, tool) {
  const search = tool.name === 'current_session_search'
  ctx.tools.register({
    ...tool,
    async execute(input, exec) {
      const signal = exec?.signal
      try {
        signal?.throwIfAborted()
        const session = exec?.agent?.session
        const id = session?.id
        if (typeof id !== 'string' || !id.trim()) {
          invalid('These tools require an active agent session', 'SESSION_QUERY_TOOL_UNAUTHORIZED')
        }
        if (!isSessionEnabled(id)) throw new ToolError('SESSION_QUERY_TOOL_DISABLED')
        const args = checkedArgs(input, tool.parameters.properties)
        const value = await tool.execute(args, { id, session, signal })
        signal?.throwIfAborted()
        return value
      } catch (error) {
        throw sanitize(error, signal, search)
      }
    },
  })
}

function assertNonNegativeInt(fieldName, value) {
  if (!Number.isSafeInteger(value) || value < 0) invalid(`${fieldName} must be a non-negative safe integer`)
}

function parseIsoTimestamp(name, value) {
  if (value === undefined) return undefined
  const match = typeof value === 'string' && ISO_WITH_TZ_RE.exec(value)
  if (!match) invalid(`${name} must be an ISO 8601 timestamp with a timezone offset or Z`)
  const [, date, hour, minute, second = '00', fraction = '', zone] = match
  const ms = Date.parse(`${date}T${hour}:${minute}:${second}.${fraction.slice(0, 3).padEnd(3, '0')}${zone}`)
  // Date.parse normalizes impossible month days and 24:00 instead of rejecting them.
  if (!Number.isSafeInteger(ms) || Number(hour) > 23 || new Date(date).toISOString().slice(0, 10) !== date) {
    invalid(`${name} is not a valid ISO 8601 timestamp`)
  }
  return { ms, remainder: fraction.slice(3).replace(/0+$/u, '') }
}

function timeRange(args) {
  const from = parseIsoTimestamp('time_from', args.time_from)
  const to = parseIsoTimestamp('time_to', args.time_to)
  if (!from && !to) return undefined
  if (from && to && (from.ms > to.ms || (from.ms === to.ms && from.remainder > to.remainder))) {
    invalid('time_from must be less than or equal to time_to')
  }
  // Events are stored in whole milliseconds. Round the inclusive lower bound up.
  const lower = from ? from.ms + (from.remainder ? 1 : 0) : 0
  if (to && to.ms < Math.max(0, lower)) return null
  return {
    ...(from && lower >= 0 ? { from: lower } : {}),
    ...(to ? { to: to.ms } : {}),
  }
}

function formatTime(value) {
  return typeof value === 'number' && Number.isFinite(value) ? new Date(value).toISOString() : 'unknown'
}

function formatSeqList(values) {
  return !Array.isArray(values) || values.length === 0 ? 'none' : values.join(', ')
}

function contentText(blocks) {
  if (!Array.isArray(blocks)) return ''
  const parts = []
  for (const block of blocks) {
    switch (block?.type) {
      case 'text':
        parts.push(block.text)
        break
      case 'tool-call':
        parts.push(`[tool-call ${block.name}]`, block.arguments)
        break
      case 'tool-addition':
      case 'tool-removal':
        parts.push(`[${block.type} ${block.toolName}]`)
        break
      case 'image':
      case 'file': {
        const name = block.attachment?.name ?? block.name
        parts.push(`[${block.type}${name ? `: ${name}` : ''}]`)
        break
      }
      // As in DSH's semantic projection, omit reasoning and unknown blocks.
    }
  }
  return parts.filter(Boolean).join('\n')
}

function extractEventText({ type, data }) {
  if (!data || typeof data !== 'object') return ''
  const parts = []
  switch (type) {
    case 'user/message':
      parts.push(contentText(data.content))
      break
    case 'assistant/message':
    case 'system/message':
    case 'developer/message':
      parts.push(contentText(data.message?.content))
      break
    case 'tool/call':
      parts.push(data.name, data.arguments)
      break
    case 'tool/result':
      parts.push(contentText(data.message?.content), data.error?.name, data.error?.code)
      break
    case 'compaction/summary':
    case 'compaction/prune':
      if (type === 'compaction/summary') parts.push(contentText(data.summary))
      if (data.shadowedRange) parts.push(`Shadowed range: ${data.shadowedRange.start}–${data.shadowedRange.end}`)
      if (data.shadowedSeqs?.length) parts.push(`Shadowed seqs: ${formatSeqList(data.shadowedSeqs)}`)
      if (data.shadowedTokenCount !== undefined) parts.push(`Shadowed tokens: ${data.shadowedTokenCount}`)
      break
    case 'todo/write':
      for (const todo of data.todos ?? []) parts.push(`${todo.status}: ${todo.content}`)
      break
    case 'turn/end':
      if (data.reason?.kind !== 'completed') parts.push(data.reason?.kind)
      break
  }
  const text = parts.filter(Boolean).join('\n').trim()
  return text.length > 600 ? `${text.slice(0, 600)}... (${text.length - 600} more chars)` : text
}

function formatNeighbor(event) {
  const text = extractEventText(event)
  const head = `- seq ${event.seq} | ${event.type} | ${formatTime(event.time)}`
  return text.length === 0 ? `${head} | (no semantic text)` : `${head}\n  ${text.replaceAll('\n', '\n  ')}`
}

async function readTitle(ctx, caller) {
  let snapshot
  try {
    snapshot = await ctx.sessionQuery.readTitle?.(caller.id, caller.signal)
  } catch (error) {
    const failure = sanitize(error, caller.signal, true)
    if (failure.name === 'AbortError' || failure.code === 'SESSION_QUERY_TOOL_UNAUTHORIZED') throw failure
    return undefined
  }
  checkRecord(snapshot, caller)
  const title = typeof snapshot === 'string' ? snapshot : snapshot?.title
  return typeof title === 'string' ? title.trim() : undefined
}

function searchFields(fields, caps) {
  if (fields === undefined) return undefined
  if (!Array.isArray(fields) || !fields.length) invalid('fields must be a non-empty array when provided')
  const indexed = caps.indexedFields ?? caps.fields ?? ALLOWED_SEARCH_FIELDS
  const available = ALLOWED_SEARCH_FIELDS.filter(field => indexed.includes(field))
  const selected = []
  for (const field of new Set(fields)) {
    if (!ALLOWED_SEARCH_FIELDS.includes(field)) invalid(`Invalid search field. Valid fields: ${ALLOWED_SEARCH_FIELDS.join(', ')}`)
    if (available.includes(field)) selected.push(field)
  }
  if (!selected.length) invalid(`None of the requested fields are indexed. Indexed fields: ${available.join(', ')}`)
  return selected
}

async function executeCurrentSessionSearch(ctx, args, caller, maxResults) {
  const query = typeof args.query === 'string' ? args.query.trim().replace(/\s+/gu, ' ') : ''
  if (!query) invalid('query must be a non-empty string', 'SESSION_QUERY_INVALID_QUERY')
  if (query.includes('\0')) invalid('query must not contain NUL', 'SESSION_QUERY_INVALID_QUERY')

  const service = typeof ctx.get === 'function' ? ctx.get('sessionSearch') : ctx.sessionSearch
  if (typeof service?.searchSession !== 'function' || typeof service.capabilities !== 'function') {
    throw new ToolError('SESSION_SEARCH_DISABLED')
  }
  const caps = service.capabilities()
  if (!caps?.enabled) throw new ToolError('SESSION_SEARCH_DISABLED', 'session search is disabled in this deployment')
  const fields = searchFields(args.fields, caps)
  const { seq_from: from, seq_to: to } = args
  if (from !== undefined) assertNonNegativeInt('seq_from', from)
  if (to !== undefined) assertNonNegativeInt('seq_to', to)
  if (from > to) invalid('seq_from must be less than or equal to seq_to')
  const time = timeRange(args)
  const step = ctx.agents.turnBoundaryOf(caller.session)?.lastStepStartSeq
  // Without a valid boundary there is no safe history to search.
  const end = Number.isSafeInteger(step) ? Math.min(to ?? Number.MAX_SAFE_INTEGER, step - 1) : -1
  const limit = Math.min(maxResults, caps.maxLimit ?? maxResults)
  let result = { items: [] }
  if (time !== null && end >= (from ?? 0)) {
    result = await service.searchSession({
      sessionId: caller.id, query, limit,
      ...(fields && { fields }),
      seq: { ...(from !== undefined && { from }), to: end },
      ...(time && { time }),
    }, { signal: caller.signal })
    caller.signal?.throwIfAborted()
    checkSession(result?.sessionId, caller)
    if (result.session !== undefined) checkSession(result.session?.id, caller)
  }

  const items = result.items.filter(hit => {
    checkRecord(hit, caller)
    if (hit.seq === null) return hit.field === 'title'
    return Number.isSafeInteger(hit.seq) && hit.seq >= (from ?? 0) && hit.seq <= end
  })
  const title = await readTitle(ctx, caller)
  const lines = title ? [`Current session — ${title}`, ''] : []
  if (!items.length) {
    lines.push('No earlier event matches found in this session.')
  } else {
    lines.push(`Current session matches (${Math.min(items.length, limit)}):`)
    for (const [index, hit] of items.slice(0, limit).entries()) {
      const loc = hit.seq === null ? 'title' : `seq ${hit.seq}`
      lines.push(`${index + 1}. ${loc} | ${hit.field} | ${formatTime(hit.time)}`, `   Snippet: ${hit.snippet}`)
    }
  }
  if (result.hasMore || items.length > limit) {
    lines.push('', 'Result cap reached. Narrow the query or add seq/field filters to find additional matches.')
  }
  if (result.complete === false) lines.push('', INCOMPLETE_NOTE)
  return lines.join('\n')
}

function checkTarget(result, caller, seq) {
  checkSession(result?.session?.id, caller)
  if (result.sessionId !== undefined) checkSession(result.sessionId, caller)
  checkRecord(result.target, caller)
  if (result.target?.seq !== seq) throw new ToolError('SESSION_QUERY_EVENT_NOT_FOUND')
}

async function executeCurrentSessionEventRead(ctx, args, caller) {
  assertNonNegativeInt('seq', args.seq)
  if (args.before !== undefined) assertNonNegativeInt('before', args.before)
  if (args.after !== undefined) assertNonNegativeInt('after', args.after)

  // The service enforces the deployment's readWindowMax independently on each side.
  const window = await ctx.sessionQuery.readEvent({
    sessionId: caller.id,
    seq: args.seq,
    ...(args.before === undefined ? {} : { before: args.before }),
    ...(args.after === undefined ? {} : { after: args.after }),
  }, caller.signal)
  caller.signal?.throwIfAborted()
  checkTarget(window, caller, args.seq)
  const events = window.events ?? []
  for (const event of events) checkRecord(event, caller)
  const before = events.filter(event => event.seq < window.target.seq)
  const after = events.filter(event => event.seq > window.target.seq)
  const lines = [
    `Target event seq ${window.target.seq}:`,
    '```json',
    JSON.stringify(window.target, null, 2),
    '```',
  ]
  if (before.length > 0) {
    lines.push('', 'Before:')
    for (const event of before) lines.push(formatNeighbor(event))
  }
  if (after.length > 0) {
    lines.push('', 'After:')
    for (const event of after) lines.push(formatNeighbor(event))
  }
  return lines.join('\n')
}

async function executeCurrentSessionEventTrace(ctx, args, caller) {
  assertNonNegativeInt('seq', args.seq)
  const trace = await ctx.sessionQuery.traceEvent({
    sessionId: caller.id,
    seq: args.seq,
  }, caller.signal)
  caller.signal?.throwIfAborted()
  checkTarget(trace, caller, args.seq)

  return [
    `Target: seq ${trace.target.seq} | ${trace.target.type} | ${trace.target.surface} | ${formatTime(trace.target.time)}`,
    `Replaced by: ${trace.replacedBy ?? 'none'}`,
    `Replacement chain: ${formatSeqList(trace.replacementChain)}`,
    `Events replaced by target: ${formatSeqList(trace.replacedEventSeqs)}`,
    `Events cited directly as sources: ${formatSeqList(trace.sourceEventSeqs)}`,
    `Direct derived events: ${formatSeqList(trace.derivedEventSeqs)}`,
  ].join('\n')
}

export function apply(ctx, rawConfig) {
  const config = resolveConfig(rawConfig)
  const isSessionEnabled = setupSessionState(ctx, config)

  register(ctx, isSessionEnabled, {
    name: 'current_session_search',
    host: 'independent',
    description: 'Search earlier events in the current session only (including history hidden by compaction, excluding the active step). Follow useful hits with current_session_event_read or current_session_event_trace.',
    parameters: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: 'Full-text query over earlier events in this session. Every word must appear (case-insensitive); quote words to match an exact phrase.',
        },
        fields: {
          type: 'array',
          items: { type: 'string', enum: ALLOWED_SEARCH_FIELDS },
          description: 'Omit for default fields. Unindexed fields are skipped. At least one requested field must be indexed.',
        },
        seq_from: {
          type: 'integer',
          description: 'Optional inclusive lower event sequence bound (non-negative integer).',
        },
        seq_to: {
          type: 'integer',
          description: 'Optional inclusive upper event sequence bound (capped before the current step).',
        },
        time_from: {
          type: 'string',
          description: 'Optional inclusive ISO 8601 timestamp lower bound with timezone offset or Z.',
        },
        time_to: {
          type: 'string',
          description: 'Optional inclusive ISO 8601 timestamp upper bound with timezone offset or Z.',
        },
      },
      required: ['query'],
      additionalProperties: false,
    },
    output: TEXT_OUTPUT,
    timeoutMs: config.searchTimeoutMs,
    isConcurrencySafe: () => true,
    execute: (args, caller) => executeCurrentSessionSearch(ctx, args, caller, config.maxSearchResults),
    presentCall: args => ({
      card: 'generic',
      kind: 'search',
      title: 'Search current session',
      rawInput: args?.query ?? '',
    }),
  })

  register(ctx, isSessionEnabled, {
    name: 'current_session_event_read',
    host: 'independent',
    description: 'Read the raw JSON of one event by sequence number in the current session only, with optional summarized neighboring events before and after it.',
    parameters: {
      type: 'object',
      properties: {
        seq: {
          type: 'integer',
          description: 'Non-negative event sequence number in the current session.',
        },
        before: {
          type: 'integer',
          description: 'Optional number of preceding events to summarize alongside the target (default 0).',
        },
        after: {
          type: 'integer',
          description: 'Optional number of following events to summarize alongside the target (default 0).',
        },
      },
      required: ['seq'],
      additionalProperties: false,
    },
    output: TEXT_OUTPUT,
    timeoutMs: config.searchTimeoutMs,
    isConcurrencySafe: () => true,
    execute: (args, caller) => executeCurrentSessionEventRead(ctx, args, caller),
    presentCall: args => ({
      card: 'generic',
      kind: 'read',
      title: `Read event ${args?.seq}`,
      rawInput: { seq: args?.seq },
    }),
  })

  register(ctx, isSessionEnabled, {
    name: 'current_session_event_trace',
    host: 'independent',
    description: 'Trace replacement, compaction, and derivation links for one event sequence number in the current session only (for example, which original events a compaction checkpoint replaced).',
    parameters: {
      type: 'object',
      properties: {
        seq: {
          type: 'integer',
          description: 'Non-negative event sequence number in the current session.',
        },
      },
      required: ['seq'],
      additionalProperties: false,
    },
    output: TEXT_OUTPUT,
    timeoutMs: config.searchTimeoutMs,
    isConcurrencySafe: () => true,
    execute: (args, caller) => executeCurrentSessionEventTrace(ctx, args, caller),
    presentCall: args => ({
      card: 'generic',
      kind: 'read',
      title: `Trace event ${args?.seq}`,
      rawInput: { seq: args?.seq },
    }),
  })
}
