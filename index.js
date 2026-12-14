/**
 * Company Brain for the DeepSeek Harness.
 *
 * A workspace-scoped top-level orchestrator. One ordinary Session is bound as
 * the brain; other root Sessions in the same workspace can ask it questions or
 * report to it, and the brain can reply, delegate to registered orchestrator
 * Sessions, broadcast to all of them, create new orchestrator Sessions, and
 * maintain a shared Markdown memory under .dsh/company-brain.
 *
 * This plugin deliberately imports no `@deepseek-ai` package: a profile bundle
 * linked from outside the profile directory is not covered by the installation's
 * package resolver. Only Node built-ins are used, and the tool definitions are
 * the registry-ready shape `ctx.tools.register` accepts.
 *
 * @module @local/dsh-company-brain
 */

import { randomUUID } from 'node:crypto'
import { promises as fs } from 'node:fs'
import path from 'node:path'

export const name = 'company-brain'

export const inject = ['tools', 'sessionController', 'workspaceRegistry', 'subagents']

/** Directory, relative to a workspace root, that holds all company state. */
const DATA_DIR = path.join('.dsh', 'company-brain')

/** Directory, relative to the state directory, that holds shared memory files. */
const MEMORY_DIR = 'memory'

/** Registry file name under the state directory. */
const REGISTRY_FILE = 'registry.json'

/** Current registry schema version. */
const REGISTRY_VERSION = 1

/** Largest Markdown memory file this plugin writes or reads in full. */
const MAX_MEMORY_BYTES = 64 * 1024

/** Search result count when a call omits `limit`. */
const MEMORY_SEARCH_DEFAULT_LIMIT = 10

/** Largest search page a caller may request. */
const MEMORY_SEARCH_MAX_LIMIT = 50

/** Largest number of files a memory listing returns. */
const MAX_MEMORY_FILES = 200

/** Search terms beyond this count are ignored. */
const MAX_QUERY_TOKENS = 8

/** Longest allowed orchestrator display name. */
const MAX_NAME_CHARS = 120

/** Longest allowed orchestrator mission. */
const MAX_MISSION_CHARS = 1000

/** Longest allowed search query. */
const MAX_QUERY_CHARS = 500

/** Serializes mutations per workspace within this Host process. */
const mutationQueues = new Map()

/** Session list rows returned by `company_directory`. */
const BRAIN_ROW_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    session_id: { type: 'string' },
    title: { type: 'string' },
    running: { type: 'boolean' },
    available: { type: 'boolean' },
    bound_at: { type: 'string' },
  },
  required: ['session_id', 'running', 'available', 'bound_at'],
}

const ORCHESTRATOR_ROW_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    session_id: { type: 'string' },
    name: { type: 'string' },
    mission: { type: 'string' },
    title: { type: 'string' },
    running: { type: 'boolean' },
    available: { type: 'boolean' },
    registered_at: { type: 'string' },
    updated_at: { type: 'string' },
  },
  required: ['session_id', 'name', 'mission', 'running', 'available', 'registered_at', 'updated_at'],
}

const CANDIDATE_ROW_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    session_id: { type: 'string' },
    title: { type: 'string' },
    running: { type: 'boolean' },
    updated_at: { type: 'string' },
  },
  required: ['session_id', 'running', 'updated_at'],
}

const DIRECTORY_OUTPUT = {
  type: 'object',
  additionalProperties: false,
  properties: {
    workspace_path: { type: 'string' },
    caller_session_id: { type: 'string' },
    caller_role: { type: 'string', enum: ['brain', 'orchestrator', 'member'] },
    brain: BRAIN_ROW_SCHEMA,
    orchestrators: { type: 'array', items: ORCHESTRATOR_ROW_SCHEMA },
    unregistered: { type: 'array', items: CANDIDATE_ROW_SCHEMA },
  },
  required: ['workspace_path', 'caller_session_id', 'caller_role', 'orchestrators'],
}

const BIND_OUTPUT = {
  type: 'object',
  additionalProperties: false,
  properties: {
    bound: { type: 'boolean' },
    changed: { type: 'boolean' },
    session_id: { type: 'string' },
    workspace_path: { type: 'string' },
    previous_brain: { type: 'string' },
  },
  required: ['bound', 'changed', 'session_id', 'workspace_path'],
}

const REGISTER_OUTPUT = {
  type: 'object',
  additionalProperties: false,
  properties: {
    session_id: { type: 'string' },
    name: { type: 'string' },
    mission: { type: 'string' },
    created: { type: 'boolean' },
  },
  required: ['session_id', 'name', 'mission', 'created'],
}

const UNREGISTER_OUTPUT = {
  type: 'object',
  additionalProperties: false,
  properties: {
    session_id: { type: 'string' },
    removed: { type: 'boolean' },
    archived: { type: 'boolean' },
  },
  required: ['session_id', 'removed'],
}

const CREATE_ORCHESTRATOR_OUTPUT = {
  type: 'object',
  additionalProperties: false,
  properties: {
    session_id: { type: 'string' },
    name: { type: 'string' },
    mission: { type: 'string' },
    renamed: { type: 'boolean' },
    title: { type: 'string' },
    agent_preset: { type: 'string' },
  },
  required: ['session_id', 'name', 'mission', 'renamed'],
}

const DELIVERY_OUTPUT = {
  type: 'object',
  additionalProperties: false,
  properties: {
    delivered: { type: 'boolean' },
    session_id: { type: 'string' },
    message_id: { type: 'string' },
    target_name: { type: 'string' },
  },
  required: ['delivered', 'session_id', 'message_id'],
}

const BROADCAST_RESULT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    session_id: { type: 'string' },
    name: { type: 'string' },
    delivered: { type: 'boolean' },
    error: { type: 'string' },
  },
  required: ['session_id', 'name', 'delivered'],
}

const BROADCAST_OUTPUT = {
  type: 'object',
  additionalProperties: false,
  properties: {
    delivered_count: { type: 'integer' },
    total: { type: 'integer' },
    results: { type: 'array', items: BROADCAST_RESULT_SCHEMA },
  },
  required: ['delivered_count', 'total', 'results'],
}

const MEMORY_MATCH_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    path: { type: 'string' },
    title: { type: 'string' },
    line: { type: 'integer' },
    snippet: { type: 'string' },
  },
  required: ['path', 'line', 'snippet'],
}

const MEMORY_SEARCH_OUTPUT = {
  type: 'object',
  additionalProperties: false,
  properties: {
    query: { type: 'string' },
    matches: { type: 'array', items: MEMORY_MATCH_SCHEMA },
    total: { type: 'integer' },
  },
  required: ['query', 'matches', 'total'],
}

const MEMORY_FILE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    path: { type: 'string' },
    title: { type: 'string' },
    bytes: { type: 'integer' },
    updated_at: { type: 'string' },
  },
  required: ['path', 'bytes', 'updated_at'],
}

const MEMORY_LIST_OUTPUT = {
  type: 'object',
  additionalProperties: false,
  properties: {
    files: { type: 'array', items: MEMORY_FILE_SCHEMA },
    total: { type: 'integer' },
    truncated: { type: 'boolean' },
  },
  required: ['files', 'total', 'truncated'],
}

const MEMORY_READ_OUTPUT = {
  type: 'object',
  additionalProperties: false,
  properties: {
    path: { type: 'string' },
    content: { type: 'string' },
    truncated: { type: 'boolean' },
  },
  required: ['path', 'content', 'truncated'],
}

const MEMORY_WRITE_OUTPUT = {
  type: 'object',
  additionalProperties: false,
  properties: {
    path: { type: 'string' },
    mode: { type: 'string', enum: ['append', 'replace'] },
    bytes: { type: 'integer' },
  },
  required: ['path', 'mode', 'bytes'],
}

/**
 * Serialize one mutation per workspace without blocking unrelated workspaces.
 * @param key - lock identity.
 * @param task - mutation to run.
 * @returns the task's own result.
 */
function withLock(key, task) {
  const previous = mutationQueues.get(key) ?? Promise.resolve()
  const result = previous.then(task)
  const settled = result.then(() => undefined, () => undefined)
  mutationQueues.set(key, settled)
  void settled.then(() => {
    if (mutationQueues.get(key) === settled) mutationQueues.delete(key)
  })
  return result
}

/** @returns true for a non-array object. */
function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** @returns true for a plain object or a missing tool argument object. */
function argsOf(value, toolName) {
  if (value === undefined || value === null) return {}
  if (!isRecord(value)) throw new Error(`${toolName} arguments must be an object`)
  return value
}

/** @returns current time as an ISO string. */
function nowIso() {
  return new Date().toISOString()
}

/** @returns a human-readable error message. */
function errorMessage(error) {
  return error instanceof Error ? error.message : String(error)
}

/** Collapse whitespace and shorten a display string. */
function compact(value, max = 160) {
  const normalized = String(value).replace(/\s+/g, ' ').trim()
  return normalized.length > max ? `${normalized.slice(0, Math.max(1, max - 1))}…` : normalized
}

/** @returns true when the calling agent is the root agent of its conversation. */
function assertRootAgent(ctx, agent) {
  try {
    if (ctx.subagents.rootOf(agent) === agent) return
  } catch {
    // Fall through to the stable rejection.
  }
  throw new Error('only the root agent of a conversation can use company brain tools')
}

/** @returns the per-step activation condition that hides the tools from subagents. */
function rootOnly(ctx) {
  return ({ agent }) => {
    if (agent === undefined) return false
    try {
      return ctx.subagents.rootOf(agent) === agent
    } catch {
      return false
    }
  }
}

/** @returns the exact caller, after tool and root checks. */
function requireCaller(ctx, exec, toolName) {
  const agent = exec?.agent
  if (agent === undefined) throw new Error(`${toolName} requires a calling agent`)
  assertRootAgent(ctx, agent)
  return agent
}

/** Validate a required non-empty string, preserving interior formatting. */
function requireText(value, label, maxChars) {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error(`${label} must be a non-empty string`)
  }
  if (maxChars !== undefined && value.length > maxChars) {
    throw new Error(`${label} must be at most ${maxChars} characters`)
  }
  return value
}

/** Validate a required display name and collapse interior whitespace. */
function requireLabel(value, label, maxChars) {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error(`${label} must be a non-empty string`)
  }
  const normalized = value.trim().replace(/\s+/g, ' ')
  if (maxChars !== undefined && normalized.length > maxChars) {
    throw new Error(`${label} must be at most ${maxChars} characters`)
  }
  return normalized
}

/** Validate a required message while preserving the caller's Markdown. */
function requireMessage(value) {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error('message must be a non-empty string')
  }
  return value
}

/** Validate a required task text while preserving the caller's Markdown. */
function requireTask(value) {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error('task must be a non-empty string')
  }
  return value
}

/** Validate a required session identifier. */
function requireSessionId(value) {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error('session_id must be a non-empty string')
  }
  return value.trim()
}

/** Validate an optional boolean switch. */
function requireBoolean(value, label) {
  if (value === undefined) return false
  if (typeof value !== 'boolean') throw new Error(`${label} must be a boolean`)
  return value
}

/** Validate a search limit. */
function requireLimit(value) {
  if (value === undefined) return MEMORY_SEARCH_DEFAULT_LIMIT
  if (!Number.isInteger(value) || value < 1 || value > MEMORY_SEARCH_MAX_LIMIT) {
    throw new Error(`limit must be an integer from 1 through ${MEMORY_SEARCH_MAX_LIMIT}`)
  }
  return value
}

/** Validate an optional memory write mode. */
function requireMode(value) {
  if (value === undefined) return 'append'
  if (value !== 'append' && value !== 'replace') {
    throw new Error('mode must be "append" or "replace"')
  }
  return value
}

/** @returns the state root for one workspace path. */
function stateRootOf(workspacePath) {
  return path.join(workspacePath, DATA_DIR)
}

/** @returns the shared memory root for one workspace path. */
function memoryRootOf(workspacePath) {
  return path.join(stateRootOf(workspacePath), MEMORY_DIR)
}

/** @returns the registry file for one workspace path. */
function registryFileOf(workspacePath) {
  return path.join(stateRootOf(workspacePath), REGISTRY_FILE)
}

/**
 * Resolve the caller's company boundary: the registered Workspace that contains
 * the calling Session. Company Brain is deliberately workspace-scoped.
 * @param ctx - plugin context carrying the Workspace registry.
 * @param agent - exact calling agent.
 * @returns workspace identity and a membership predicate.
 */
function companyContext(ctx, agent) {
  const sessionId = agent.session.id
  const workspaces = ctx.workspaceRegistry.list()
  const workspace = workspaces.find(item => item.sessionIds.includes(sessionId))
  if (workspace === undefined) {
    throw new Error('Company Brain requires this session to belong to a DSH workspace')
  }
  return {
    workspacePath: workspace.path,
    workspaceId: workspace.id,
    workspace,
    containsSummary(summary) {
      return workspace.sessionIds.includes(summary.sessionId)
    },
  }
}

/** Read the visible ordinary Sessions in one company boundary, newest first. */
async function loadCompanySessions(ctx, company, signal) {
  const result = await ctx.sessionController.list({}, signal)
  if (!isRecord(result) || !Array.isArray(result.items)) {
    throw new Error('sessionController.list returned an unexpected shape')
  }
  const archived = new Set(ctx.workspaceRegistry.archivedSessionIds)
  return result.items
    .filter(summary => summary.origin !== 'subagent')
    .filter(summary => !archived.has(summary.sessionId))
    .filter(summary => company.containsSummary(summary))
}

/** @returns the durable title of a Session list row, when present. */
function titleOf(summary) {
  const title = summary.projections?.values?.title
  return typeof title === 'string' && title.length > 0 ? title : undefined
}

/** @returns the model-facing label for the sender of a relay message. */
function senderLabelOf(state, sessions, sessionId) {
  const orchestrator = state.orchestrators.find(row => row.sessionId === sessionId)
  if (orchestrator !== undefined) return `Orchestrator ${orchestrator.name}`
  const summary = sessions.find(row => row.sessionId === sessionId)
  const title = summary === undefined ? undefined : titleOf(summary)
  return title === undefined ? 'Agent' : `Agent ${compact(title, 80)}`
}

/** @returns a display name for a target Session. */
function targetLabelOf(state, sessions, sessionId) {
  const orchestrator = state.orchestrators.find(row => row.sessionId === sessionId)
  if (orchestrator !== undefined) return orchestrator.name
  const summary = sessions.find(row => row.sessionId === sessionId)
  return summary === undefined ? sessionId : titleOf(summary) ?? sessionId
}

/** @returns an empty registry value. */
function emptyRegistry() {
  return { version: REGISTRY_VERSION, brain: null, orchestrators: [] }
}

/** Throw a consistent diagnostic for a malformed registry. */
function invalidRegistry(file, detail) {
  return new Error(`Company Brain registry "${file}" is invalid: ${detail}`)
}

/** Validate a parsed registry document. */
function normalizeRegistry(value, file) {
  if (!isRecord(value)) throw invalidRegistry(file, 'expected a JSON object')
  if (value.version !== REGISTRY_VERSION) {
    throw invalidRegistry(file, `unsupported version ${JSON.stringify(value.version)}`)
  }
  let brain = null
  if (value.brain !== undefined && value.brain !== null) {
    if (!isRecord(value.brain)
      || typeof value.brain.sessionId !== 'string' || value.brain.sessionId.length === 0
      || typeof value.brain.boundAt !== 'string' || value.brain.boundAt.length === 0) {
      throw invalidRegistry(file, 'brain must be null or { sessionId, boundAt }')
    }
    brain = { sessionId: value.brain.sessionId, boundAt: value.brain.boundAt }
  }
  const rawOrchestrators = value.orchestrators === undefined ? [] : value.orchestrators
  if (!Array.isArray(rawOrchestrators)) throw invalidRegistry(file, 'orchestrators must be an array')
  const orchestrators = rawOrchestrators.map((row, index) => {
    if (!isRecord(row)
      || typeof row.sessionId !== 'string' || row.sessionId.length === 0
      || typeof row.name !== 'string' || row.name.length === 0
      || typeof row.mission !== 'string'
      || typeof row.registeredAt !== 'string' || row.registeredAt.length === 0
      || typeof row.updatedAt !== 'string' || row.updatedAt.length === 0) {
      throw invalidRegistry(file, `orchestrators[${index}] must be { sessionId, name, mission, registeredAt, updatedAt }`)
    }
    return {
      sessionId: row.sessionId,
      name: row.name,
      mission: row.mission,
      registeredAt: row.registeredAt,
      updatedAt: row.updatedAt,
    }
  })
  return { version: REGISTRY_VERSION, brain, orchestrators }
}

/** Read one workspace's registry; a missing file is an empty registry. */
async function readRegistry(company) {
  const file = registryFileOf(company.workspacePath)
  let raw
  try {
    raw = await fs.readFile(file, 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') return emptyRegistry()
    throw error
  }
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch (error) {
    throw new Error(`Company Brain registry "${file}" is not valid JSON: ${errorMessage(error)}`)
  }
  return normalizeRegistry(parsed, file)
}

/** Create the state and memory directories if needed. */
async function ensureLayout(company) {
  await fs.mkdir(memoryRootOf(company.workspacePath), { recursive: true })
  const ignore = path.join(stateRootOf(company.workspacePath), '.gitignore')
  try {
    await fs.writeFile(ignore, 'registry.json\n', { encoding: 'utf8', flag: 'wx' })
  } catch (error) {
    if (error?.code !== 'EEXIST') throw error
  }
}

/** Atomically replace a UTF-8 text file. */
async function writeTextAtomic(file, text) {
  await fs.mkdir(path.dirname(file), { recursive: true })
  const temporary = path.join(
    path.dirname(file),
    `.${path.basename(file)}.${process.pid}.${randomUUID()}.tmp`,
  )
  try {
    await fs.writeFile(temporary, text, 'utf8')
    await fs.rename(temporary, file)
  } catch (error) {
    await fs.rm(temporary, { force: true }).catch(() => {})
    throw error
  }
}

/** Write one workspace's registry. */
async function writeRegistry(company, state) {
  await ensureLayout(company)
  await writeTextAtomic(registryFileOf(company.workspacePath), `${JSON.stringify(state, null, 2)}\n`)
}

/** Read one regular file up to a byte cap. */
async function readBoundedText(file, maxBytes) {
  const handle = await fs.open(file, 'r')
  try {
    const stat = await handle.stat()
    const length = Math.min(stat.size, maxBytes)
    const buffer = Buffer.alloc(length)
    const { bytesRead } = await handle.read(buffer, 0, length, 0)
    return {
      content: buffer.subarray(0, bytesRead).toString('utf8'),
      bytes: stat.size,
      truncated: stat.size > bytesRead,
    }
  } finally {
    await handle.close().catch(() => {})
  }
}

/** Build and freeze a durable user-role relay message. */
function relayMessage(senderSessionId, text) {
  const message = {
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text }],
    source: {
      kind: 'agent-message',
      form: 'relay',
      senderSessionId,
    },
  }
  return Object.freeze({
    ...message,
    content: Object.freeze(message.content.map(block => Object.freeze({ ...block }))),
    source: Object.freeze({ ...message.source }),
  })
}

/** Deliver one relay message and wake the target Session. */
async function deliverRelay(ctx, senderSessionId, targetSessionId, text) {
  const message = relayMessage(senderSessionId, text)
  const resolved = await ctx.sessionController.resolveAgent(targetSessionId)
  if (resolved.error !== undefined) {
    throw new Error(`could not open session "${targetSessionId}": ${resolved.error.message}`)
  }
  resolved.agent.steer(message)
  return message
}

/** @returns one text block for a tool renderer. */
function textBlock(text) {
  return [{ type: 'text', text }]
}

/** @returns a readable Session status. */
function sessionStatus(row) {
  if (row.available === false) return 'unavailable'
  return row.running ? 'running' : 'idle'
}

/** Render the company directory. */
function renderDirectory(value) {
  const lines = [
    `Workspace: ${value.workspace_path}`,
    `Caller: ${value.caller_session_id} (${value.caller_role})`,
  ]
  if (value.brain === undefined) {
    lines.push('Brain: (none)')
  } else {
    const title = value.brain.title === undefined ? '' : ` "${compact(value.brain.title, 60)}"`
    lines.push(`Brain:${title} (${value.brain.session_id}) [${sessionStatus(value.brain)}]`)
  }
  lines.push(`Orchestrators (${value.orchestrators.length}):`)
  if (value.orchestrators.length === 0) lines.push('  (none)')
  for (const row of value.orchestrators) {
    const title = row.title === undefined ? '' : ` (session title: ${compact(row.title, 60)})`
    lines.push(
      `  - ${row.name} (${row.session_id}) [${sessionStatus(row)}] — ${compact(row.mission, 160)}${title}`,
    )
  }
  if (value.unregistered !== undefined) {
    lines.push(`Unregistered sessions (${value.unregistered.length}):`)
    if (value.unregistered.length === 0) lines.push('  (none)')
    for (const row of value.unregistered) {
      const title = row.title === undefined ? '(untitled)' : compact(row.title, 80)
      lines.push(`  - ${title} (${row.session_id}) [${sessionStatus(row)}]`)
    }
  }
  return textBlock(lines.join('\n'))
}

/** Render a bind result. */
function renderBind(value) {
  if (!value.changed) {
    return textBlock(`This session (${value.session_id}) is already the Company Brain for ${value.workspace_path}.`)
  }
  const lines = [
    `This session (${value.session_id}) is now the Company Brain for ${value.workspace_path}.`,
  ]
  if (value.previous_brain !== undefined) lines.push(`Previous brain: ${value.previous_brain}.`)
  return textBlock(lines.join('\n'))
}

/** Render a registry update. */
function renderRegister(value) {
  return textBlock(
    `${value.created ? 'Registered' : 'Updated'} orchestrator ${value.name} (${value.session_id}).\n`
    + `Mission: ${compact(value.mission, 200)}`,
  )
}

/** Render an unregister result. */
function renderUnregister(value) {
  if (!value.removed) return textBlock(`Session ${value.session_id} was not registered as an orchestrator.`)
  return textBlock(value.archived === true
    ? `Removed the orchestrator registration for ${value.session_id} and archived the session.`
    : `Removed the orchestrator registration for ${value.session_id}.`)
}

/** Render a created orchestrator. */
function renderCreateOrchestrator(value) {
  const lines = [
    `Created orchestrator ${value.name} (${value.session_id}) and registered it.`,
  ]
  if (!value.renamed) lines.push('The session title could not be set; the registry name is authoritative.')
  if (value.agent_preset !== undefined) lines.push(`Agent preset: ${value.agent_preset}.`)
  lines.push('The new session is blank; delegate work to it with company_delegate.')
  return textBlock(lines.join('\n'))
}

/** Render a relay delivery result. */
function renderDelivery(value) {
  const name = value.target_name === undefined ? value.session_id : value.target_name
  return textBlock(`Message delivered to ${name} (${value.session_id}).`)
}

/** Render a broadcast result. */
function renderBroadcast(value) {
  if (value.total === 0) return textBlock('No registered orchestrators to broadcast to.')
  const lines = [`Broadcast delivered to ${value.delivered_count} of ${value.total} orchestrator(s).`]
  for (const result of value.results) {
    if (result.delivered) continue
    lines.push(`- ${result.name} (${result.session_id}) was not delivered: ${result.error ?? 'unknown error'}`)
  }
  return textBlock(lines.join('\n'))
}

/** Render memory search results. */
function renderMemorySearch(value) {
  if (value.total === 0) return textBlock(`No company memory matches for "${compact(value.query, 80)}".`)
  const lines = [
    `Company memory matches for "${compact(value.query, 80)}": showing ${value.matches.length} of ${value.total} matching file(s).`,
  ]
  for (const match of value.matches) {
    const title = match.title === undefined ? '' : ` — ${compact(match.title, 80)}`
    lines.push(`- ${match.path}:${match.line}${title}\n  ${match.snippet}`)
  }
  return textBlock(lines.join('\n'))
}

/** Render a memory listing. */
function renderMemoryList(value) {
  if (value.files.length === 0) return textBlock('No company memory files yet.')
  const lines = [`Company memory files (${value.files.length} of ${value.total}):`]
  for (const file of value.files) {
    const title = file.title === undefined ? '' : ` — ${compact(file.title, 80)}`
    lines.push(`- ${file.path} (${file.bytes} bytes)${title}`)
  }
  if (value.truncated) lines.push('[Listing truncated at the file cap.]')
  return textBlock(lines.join('\n'))
}

/** Render a memory file read. */
function renderMemoryRead(value) {
  const suffix = value.truncated ? '\n\n[Truncated: this file exceeds the memory read limit.]' : ''
  return textBlock(`Company memory: ${value.path}\n\n${value.content}${suffix}`)
}

/** Render a memory write. */
function renderMemoryWrite(value) {
  const verb = value.mode === 'append' ? 'Appended to' : 'Replaced'
  return textBlock(`${verb} ${value.path} (${value.bytes} bytes).`)
}

/** Validate a memory path and resolve it below this workspace's memory root. */
function memoryPathOf(company, requested) {
  if (typeof requested !== 'string' || requested.trim().length === 0) {
    throw new Error('path must be a non-empty string')
  }
  const raw = requested.trim().replace(/\\/g, '/')
  if (raw.startsWith('/') || /^[A-Za-z]:\//.test(raw)) {
    throw new Error('path must be relative to the company memory directory')
  }
  let relative = raw
  while (relative.startsWith('./')) relative = relative.slice(2)
  if (relative.startsWith('memory/')) relative = relative.slice('memory/'.length)
  const normalized = path.posix.normalize(relative)
  if (normalized === '.' || normalized === '..' || normalized.startsWith('../') || normalized.startsWith('/')) {
    throw new Error('path must stay inside the company memory directory')
  }
  if (!normalized.endsWith('.md')) throw new Error('path must end with .md')
  const root = memoryRootOf(company.workspacePath)
  const absolute = path.resolve(root, normalized)
  const prefix = root.endsWith(path.sep) ? root : `${root}${path.sep}`
  if (!absolute.startsWith(prefix)) throw new Error('path must stay inside the company memory directory')
  return { relative: normalized, absolute }
}

/** Walk Markdown files below a memory directory without following symlinks. */
async function listMemoryFiles(memoryRoot) {
  const found = []
  async function walk(directory, prefix, depth) {
    if (depth > 8) return
    let entries
    try {
      entries = await fs.readdir(directory, { withFileTypes: true })
    } catch (error) {
      if (error?.code === 'ENOENT') return
      throw error
    }
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue
      const relative = prefix.length === 0 ? entry.name : `${prefix}/${entry.name}`
      if (entry.isDirectory()) {
        await walk(path.join(directory, entry.name), relative, depth + 1)
        continue
      }
      if (!entry.isFile()) continue
      if (!entry.name.toLowerCase().endsWith('.md')) continue
      found.push({ absolute: path.join(directory, entry.name), relative })
    }
  }
  await walk(memoryRoot, '', 0)
  found.sort((left, right) => left.relative.localeCompare(right.relative))
  return found
}

/** @returns the first Markdown H1 of a file, when present. */
function markdownTitle(content) {
  const match = content.match(/^\s*#\s+(.+?)\s*#*\s*$/m)
  return match === null ? undefined : compact(match[1], 120)
}

/** @returns the first line that contains any search term, shortened around the hit. */
function snippetOf(line, tokens) {
  const cleaned = line.trim().replace(/\s+/g, ' ')
  if (cleaned.length <= 240) return cleaned
  const lower = cleaned.toLowerCase()
  let index = -1
  for (const token of tokens) {
    const found = lower.indexOf(token)
    if (found >= 0 && (index < 0 || found < index)) index = found
  }
  if (index < 0) return `${cleaned.slice(0, 239)}…`
  const start = Math.max(0, index - 80)
  const end = Math.min(cleaned.length, start + 240)
  return `${start > 0 ? '…' : ''}${cleaned.slice(start, end)}${end < cleaned.length ? '…' : ''}`
}

/** @returns the number of non-overlapping occurrences of a term. */
function countOccurrences(haystack, needle) {
  if (needle.length === 0) return 0
  let count = 0
  let index = 0
  for (;;) {
    const found = haystack.indexOf(needle, index)
    if (found < 0) return count
    count += 1
    index = found + needle.length
  }
}

/** Execute `company_directory`. */
async function executeDirectory(ctx, args, exec) {
  const request = argsOf(args, 'company_directory')
  const includeUnregistered = requireBoolean(request.include_unregistered, 'include_unregistered')
  const agent = requireCaller(ctx, exec, 'company_directory')
  const company = companyContext(ctx, agent)
  const state = await readRegistry(company)
  const sessions = await loadCompanySessions(ctx, company, exec.signal)
  const byId = new Map(sessions.map(summary => [summary.sessionId, summary]))
  const callerRole = state.brain?.sessionId === agent.session.id
    ? 'brain'
    : state.orchestrators.some(row => row.sessionId === agent.session.id)
      ? 'orchestrator'
      : 'member'

  const value = {
    workspace_path: company.workspacePath,
    caller_session_id: agent.session.id,
    caller_role: callerRole,
    orchestrators: state.orchestrators.map(row => {
      const summary = byId.get(row.sessionId)
      const title = summary === undefined ? undefined : titleOf(summary)
      return {
        session_id: row.sessionId,
        name: row.name,
        mission: row.mission,
        ...(title === undefined ? {} : { title }),
        running: summary?.running === true,
        available: summary !== undefined,
        registered_at: row.registeredAt,
        updated_at: row.updatedAt,
      }
    }),
  }
  if (state.brain !== null) {
    const summary = byId.get(state.brain.sessionId)
    const title = summary === undefined ? undefined : titleOf(summary)
    value.brain = {
      session_id: state.brain.sessionId,
      ...(title === undefined ? {} : { title }),
      running: summary?.running === true,
      available: summary !== undefined,
      bound_at: state.brain.boundAt,
    }
  }
  if (includeUnregistered) {
    const registered = new Set(state.orchestrators.map(row => row.sessionId))
    if (state.brain !== null) registered.add(state.brain.sessionId)
    value.unregistered = sessions
      .filter(summary => !registered.has(summary.sessionId))
      .sort((left, right) => right.updatedAt - left.updatedAt)
      .map(summary => {
        const title = titleOf(summary)
        return {
          session_id: summary.sessionId,
          ...(title === undefined ? {} : { title }),
          running: summary.running,
          updated_at: new Date(summary.updatedAt).toISOString(),
        }
      })
  }
  return value
}

/** Execute `company_bind_brain`. */
async function executeBindBrain(ctx, args, exec) {
  const request = argsOf(args, 'company_bind_brain')
  const replace = requireBoolean(request.replace, 'replace')
  const agent = requireCaller(ctx, exec, 'company_bind_brain')
  const company = companyContext(ctx, agent)
  return withLock(stateRootOf(company.workspacePath), async () => {
    await ensureLayout(company)
    const state = await readRegistry(company)
    const current = state.brain?.sessionId
    if (current === agent.session.id) {
      return {
        bound: true,
        changed: false,
        session_id: agent.session.id,
        workspace_path: company.workspacePath,
      }
    }
    if (current !== undefined && !replace) {
      throw new Error(
        `session "${current}" is already the Company Brain for this workspace; `
        + 'pass replace: true to replace it',
      )
    }
    state.brain = { sessionId: agent.session.id, boundAt: nowIso() }
    state.orchestrators = state.orchestrators.filter(row => row.sessionId !== agent.session.id)
    await writeRegistry(company, state)
    return {
      bound: true,
      changed: true,
      session_id: agent.session.id,
      workspace_path: company.workspacePath,
      ...(current === undefined ? {} : { previous_brain: current }),
    }
  })
}

/** Execute `company_register`. */
async function executeRegister(ctx, args, exec) {
  const request = argsOf(args, 'company_register')
  const agent = requireCaller(ctx, exec, 'company_register')
  const name = requireLabel(request.name, 'name', MAX_NAME_CHARS)
  const mission = requireText(request.mission, 'mission', MAX_MISSION_CHARS)
  const company = companyContext(ctx, agent)
  const targetId = request.session_id === undefined ? agent.session.id : requireSessionId(request.session_id)

  return withLock(stateRootOf(company.workspacePath), async () => {
    await ensureLayout(company)
    const state = await readRegistry(company)
    const callerIsBrain = state.brain?.sessionId === agent.session.id
    if (targetId !== agent.session.id && !callerIsBrain) {
      throw new Error('only the Company Brain can register another session')
    }
    if (state.brain?.sessionId === targetId) {
      throw new Error('the Company Brain cannot also be registered as an orchestrator')
    }
    const sessions = await loadCompanySessions(ctx, company, exec.signal)
    if (!sessions.some(summary => summary.sessionId === targetId)) {
      throw new Error(`session "${targetId}" is not an ordinary session in this workspace`)
    }
    const duplicate = state.orchestrators.find(
      row => row.sessionId !== targetId && row.name.toLowerCase() === name.toLowerCase(),
    )
    if (duplicate !== undefined) {
      throw new Error(`another orchestrator is already named "${duplicate.name}"`)
    }
    const existing = state.orchestrators.find(row => row.sessionId === targetId)
    let created = false
    if (existing !== undefined) {
      existing.name = name
      existing.mission = mission
      existing.updatedAt = nowIso()
    } else {
      const now = nowIso()
      state.orchestrators.push({
        sessionId: targetId,
        name,
        mission,
        registeredAt: now,
        updatedAt: now,
      })
      created = true
    }
    await writeRegistry(company, state)
    return { session_id: targetId, name, mission, created }
  })
}

/** Execute `company_unregister`. */
async function executeUnregister(ctx, args, exec) {
  const request = argsOf(args, 'company_unregister')
  const agent = requireCaller(ctx, exec, 'company_unregister')
  const company = companyContext(ctx, agent)
  const targetId = request.session_id === undefined ? agent.session.id : requireSessionId(request.session_id)
  const archive = requireBoolean(request.archive, 'archive')

  return withLock(stateRootOf(company.workspacePath), async () => {
    const state = await readRegistry(company)
    const callerIsBrain = state.brain?.sessionId === agent.session.id
    if (targetId !== agent.session.id && !callerIsBrain) {
      throw new Error('only the Company Brain can remove another session')
    }
    if (state.brain?.sessionId === targetId) {
      throw new Error('the Company Brain is not an orchestrator')
    }
    if (archive && targetId === agent.session.id) {
      throw new Error('an orchestrator cannot archive its own session; ask the Company Brain to archive it')
    }
    const index = state.orchestrators.findIndex(row => row.sessionId === targetId)
    if (archive && index === -1) {
      throw new Error(`session "${targetId}" is not a registered orchestrator`)
    }
    if (archive) {
      try {
        await ctx.workspaceRegistry.archiveSession(targetId)
      } catch (error) {
        throw new Error(`could not archive session "${targetId}": ${errorMessage(error)}`)
      }
    }
    if (index === -1) return { session_id: targetId, removed: false }
    state.orchestrators.splice(index, 1)
    await writeRegistry(company, state)
    return {
      session_id: targetId,
      removed: true,
      ...(archive ? { archived: true } : {}),
    }
  })
}

/** Execute `company_create_orchestrator`. */
async function executeCreateOrchestrator(ctx, args, exec) {
  const request = argsOf(args, 'company_create_orchestrator')
  const agent = requireCaller(ctx, exec, 'company_create_orchestrator')
  const name = requireLabel(request.name, 'name', MAX_NAME_CHARS)
  const mission = requireText(request.mission, 'mission', MAX_MISSION_CHARS)
  const agentPreset = request.agent_preset === undefined
    ? undefined
    : requireLabel(request.agent_preset, 'agent_preset', 120)
  const company = companyContext(ctx, agent)

  return withLock(stateRootOf(company.workspacePath), async () => {
    await ensureLayout(company)
    const state = await readRegistry(company)
    if (state.brain?.sessionId !== agent.session.id) {
      throw new Error('only the Company Brain can create an orchestrator')
    }
    const duplicate = state.orchestrators.find(row => row.name.toLowerCase() === name.toLowerCase())
    if (duplicate !== undefined) {
      throw new Error(`another orchestrator is already named "${duplicate.name}"`)
    }
    const createRequest = { workspaceId: company.workspaceId }
    if (agentPreset !== undefined) createRequest.agentPreset = agentPreset
    let created
    try {
      created = await ctx.sessionController.create(createRequest)
    } catch (error) {
      throw new Error(`could not create an orchestrator session: ${errorMessage(error)}`)
    }
    const sessionId = created.sessionId
    let renamed = false
    let finalTitle
    if (typeof ctx.sessionController.rename === 'function') {
      try {
        const result = await ctx.sessionController.rename({ sessionId, title: name })
        finalTitle = typeof result?.title === 'string' ? result.title : undefined
        renamed = true
      } catch {
        // The title is cosmetic; the registry name remains authoritative.
      }
    }
    const now = nowIso()
    state.orchestrators.push({
      sessionId,
      name,
      mission,
      registeredAt: now,
      updatedAt: now,
    })
    try {
      await writeRegistry(company, state)
    } catch (error) {
      throw new Error(
        `orchestrator session "${sessionId}" was created but could not be registered: ${errorMessage(error)}`,
      )
    }
    return {
      session_id: sessionId,
      name,
      mission,
      renamed,
      ...(finalTitle === undefined ? {} : { title: finalTitle }),
      ...(typeof created.agentPreset === 'string' ? { agent_preset: created.agentPreset } : {}),
    }
  })
}

/** Execute `company_ask`. */
async function executeAsk(ctx, args, exec) {
  const request = argsOf(args, 'company_ask')
  const agent = requireCaller(ctx, exec, 'company_ask')
  const body = requireMessage(request.message)
  const company = companyContext(ctx, agent)
  const state = await readRegistry(company)
  const brainId = state.brain?.sessionId
  if (brainId === undefined) {
    throw new Error('no Company Brain is bound in this workspace; ask the user to bind one with company_bind_brain')
  }
  if (brainId === agent.session.id) throw new Error('the Company Brain cannot ask itself')
  const sessions = await loadCompanySessions(ctx, company, exec.signal)
  if (!sessions.some(summary => summary.sessionId === brainId)) {
    throw new Error(`the bound Company Brain session "${brainId}" is unavailable`)
  }
  const senderLabel = senderLabelOf(state, sessions, agent.session.id)
  const text = `${senderLabel} (session ${agent.session.id}) asks the Company Brain:\n\n`
    + `${body}\n\n---\n`
    + `To reply, call company_reply with session_id "${agent.session.id}" and message set to your reply. `
    + 'If this needs an orchestrator, delegate it with company_delegate.'
  const message = await deliverRelay(ctx, agent.session.id, brainId, text)
  return {
    delivered: true,
    session_id: brainId,
    message_id: message.id,
    target_name: 'Company Brain',
  }
}

/** Execute `company_report`. */
async function executeReport(ctx, args, exec) {
  const request = argsOf(args, 'company_report')
  const agent = requireCaller(ctx, exec, 'company_report')
  const body = requireMessage(request.message)
  const company = companyContext(ctx, agent)
  const state = await readRegistry(company)
  if (state.brain?.sessionId === agent.session.id) {
    throw new Error('the Company Brain does not report to itself; use company_reply or company_delegate')
  }
  const orchestrator = state.orchestrators.find(row => row.sessionId === agent.session.id)
  if (orchestrator === undefined) {
    throw new Error(
      'only a registered orchestrator can report; register this session with company_register, '
      + 'or ask a question with company_ask',
    )
  }
  const brainId = state.brain?.sessionId
  if (brainId === undefined) {
    throw new Error('no Company Brain is bound in this workspace')
  }
  const sessions = await loadCompanySessions(ctx, company, exec.signal)
  if (!sessions.some(summary => summary.sessionId === brainId)) {
    throw new Error(`the bound Company Brain session "${brainId}" is unavailable`)
  }
  const text = `Orchestrator ${orchestrator.name} (session ${agent.session.id}) reports to the Company Brain:\n\n`
    + `${body}\n\n---\n`
    + `Acknowledge with company_reply to session "${agent.session.id}" if a direct answer is needed; `
    + 'delegate follow-up work with company_delegate.'
  const message = await deliverRelay(ctx, agent.session.id, brainId, text)
  return {
    delivered: true,
    session_id: brainId,
    message_id: message.id,
    target_name: 'Company Brain',
  }
}

/** Execute `company_delegate`. */
async function executeDelegate(ctx, args, exec) {
  const request = argsOf(args, 'company_delegate')
  const agent = requireCaller(ctx, exec, 'company_delegate')
  const name = requireLabel(request.orchestrator, 'orchestrator', MAX_NAME_CHARS)
  const task = requireTask(request.task)
  const company = companyContext(ctx, agent)
  const state = await readRegistry(company)
  if (state.brain?.sessionId !== agent.session.id) {
    throw new Error('only the Company Brain can delegate to an orchestrator')
  }
  const matches = state.orchestrators.filter(row => row.name.toLowerCase() === name.toLowerCase())
  if (matches.length === 0) {
    const names = state.orchestrators.map(row => row.name).join(', ')
    throw new Error(
      `no registered orchestrator named "${name}"`
      + (names.length === 0 ? '' : `; registered: ${names}`),
    )
  }
  if (matches.length > 1) {
    throw new Error(`more than one orchestrator is named "${name}"; resolve the duplicate registration first`)
  }
  const target = matches[0]
  const sessions = await loadCompanySessions(ctx, company, exec.signal)
  if (!sessions.some(summary => summary.sessionId === target.sessionId)) {
    throw new Error(`registered orchestrator "${target.name}" (${target.sessionId}) is unavailable`)
  }
  const text = `The Company Brain (session ${agent.session.id}) delegated a task to orchestrator ${target.name}:\n\n`
    + `${task}\n\n---\n`
    + 'Report progress or completion with company_report. Ask blocking questions with company_ask.'
  const message = await deliverRelay(ctx, agent.session.id, target.sessionId, text)
  return {
    delivered: true,
    session_id: target.sessionId,
    message_id: message.id,
    target_name: target.name,
  }
}

/** Execute `company_reply`. */
async function executeReply(ctx, args, exec) {
  const request = argsOf(args, 'company_reply')
  const agent = requireCaller(ctx, exec, 'company_reply')
  const targetId = requireSessionId(request.session_id)
  const body = requireMessage(request.message)
  const company = companyContext(ctx, agent)
  const state = await readRegistry(company)
  if (state.brain?.sessionId !== agent.session.id) {
    throw new Error('only the Company Brain can reply to a session')
  }
  if (targetId === agent.session.id) throw new Error('the Company Brain cannot reply to itself')
  const sessions = await loadCompanySessions(ctx, company, exec.signal)
  if (!sessions.some(summary => summary.sessionId === targetId)) {
    throw new Error(`session "${targetId}" is not an ordinary session in this workspace`)
  }
  const text = `The Company Brain (session ${agent.session.id}) replied:\n\n`
    + `${body}\n\n---\n`
    + 'Use company_ask for follow-up questions. Registered orchestrators report progress with company_report.'
  const message = await deliverRelay(ctx, agent.session.id, targetId, text)
  return {
    delivered: true,
    session_id: targetId,
    message_id: message.id,
    target_name: targetLabelOf(state, sessions, targetId),
  }
}

/** Execute `company_broadcast`. */
async function executeBroadcast(ctx, args, exec) {
  const request = argsOf(args, 'company_broadcast')
  const agent = requireCaller(ctx, exec, 'company_broadcast')
  const body = requireMessage(request.message)
  const company = companyContext(ctx, agent)
  const state = await readRegistry(company)
  if (state.brain?.sessionId !== agent.session.id) {
    throw new Error('only the Company Brain can broadcast to orchestrators')
  }
  const sessions = await loadCompanySessions(ctx, company, exec.signal)
  const text = `The Company Brain (session ${agent.session.id}) sent this message to all orchestrators:\n\n`
    + `${body}\n\n---\n`
    + 'Report progress or completion with company_report. Ask blocking questions with company_ask.'
  const results = []
  for (const orchestrator of state.orchestrators) {
    if (!sessions.some(summary => summary.sessionId === orchestrator.sessionId)) {
      results.push({
        session_id: orchestrator.sessionId,
        name: orchestrator.name,
        delivered: false,
        error: 'session is unavailable',
      })
      continue
    }
    try {
      await deliverRelay(ctx, agent.session.id, orchestrator.sessionId, text)
      results.push({
        session_id: orchestrator.sessionId,
        name: orchestrator.name,
        delivered: true,
      })
    } catch (error) {
      results.push({
        session_id: orchestrator.sessionId,
        name: orchestrator.name,
        delivered: false,
        error: compact(errorMessage(error), 200),
      })
    }
  }
  return {
    delivered_count: results.filter(result => result.delivered).length,
    total: state.orchestrators.length,
    results,
  }
}

/** Execute `company_memory_search`. */
async function executeMemorySearch(ctx, args, exec) {
  const request = argsOf(args, 'company_memory_search')
  const agent = requireCaller(ctx, exec, 'company_memory_search')
  const query = requireText(request.query, 'query', MAX_QUERY_CHARS).trim()
  if (query.length === 0) throw new Error('query must be a non-empty string')
  const limit = requireLimit(request.limit)
  const company = companyContext(ctx, agent)
  const files = await listMemoryFiles(memoryRootOf(company.workspacePath))
  const tokens = [...new Set(query.toLowerCase().split(/\s+/u).filter(Boolean))].slice(0, MAX_QUERY_TOKENS)
  const matches = []
  for (const file of files) {
    const read = await readBoundedText(file.absolute, MAX_MEMORY_BYTES)
    const lower = read.content.toLowerCase()
    if (!tokens.every(token => lower.includes(token))) continue
    const title = markdownTitle(read.content)
    const lines = read.content.split(/\r?\n/)
    let lineIndex = lines.findIndex(line => {
      const candidate = line.toLowerCase()
      return tokens.some(token => candidate.includes(token))
    })
    if (lineIndex < 0) lineIndex = 0
    const snippet = snippetOf(lines[lineIndex] ?? '', tokens)
    let score = 0
    const titleLower = title === undefined ? '' : title.toLowerCase()
    for (const token of tokens) {
      if (titleLower.includes(token)) score += 10
      score += countOccurrences(lower, token)
    }
    matches.push({ path: file.relative, ...(title === undefined ? {} : { title }), line: lineIndex + 1, snippet, score })
  }
  matches.sort((left, right) => right.score - left.score || left.path.localeCompare(right.path))
  const total = matches.length
  return {
    query,
    matches: matches.slice(0, limit).map(({ score: _score, ...match }) => match),
    total,
  }
}

/** Execute `company_memory_list`. */
async function executeMemoryList(ctx, args, exec) {
  argsOf(args, 'company_memory_list')
  const agent = requireCaller(ctx, exec, 'company_memory_list')
  const company = companyContext(ctx, agent)
  const files = await listMemoryFiles(memoryRootOf(company.workspacePath))
  const shown = files.slice(0, MAX_MEMORY_FILES)
  const value = {
    files: [],
    total: files.length,
    truncated: files.length > shown.length,
  }
  for (const file of shown) {
    let stat
    try {
      stat = await fs.stat(file.absolute)
    } catch (error) {
      if (error?.code === 'ENOENT') continue
      throw error
    }
    const read = await readBoundedText(file.absolute, 8192)
    const title = markdownTitle(read.content)
    value.files.push({
      path: file.relative,
      ...(title === undefined ? {} : { title }),
      bytes: stat.size,
      updated_at: stat.mtime.toISOString(),
    })
  }
  return value
}

/** Execute `company_memory_read`. */
async function executeMemoryRead(ctx, args, exec) {
  const request = argsOf(args, 'company_memory_read')
  const agent = requireCaller(ctx, exec, 'company_memory_read')
  const company = companyContext(ctx, agent)
  const target = memoryPathOf(company, request.path)
  let stat
  try {
    stat = await fs.lstat(target.absolute)
  } catch (error) {
    if (error?.code === 'ENOENT') throw new Error(`memory file "${target.relative}" does not exist`)
    throw error
  }
  if (!stat.isFile()) throw new Error(`memory file "${target.relative}" is not a regular file`)
  const read = await readBoundedText(target.absolute, MAX_MEMORY_BYTES)
  return { path: target.relative, content: read.content, truncated: read.truncated }
}

/** Execute `company_memory_write`. */
async function executeMemoryWrite(ctx, args, exec) {
  const request = argsOf(args, 'company_memory_write')
  const agent = requireCaller(ctx, exec, 'company_memory_write')
  const company = companyContext(ctx, agent)
  const mode = requireMode(request.mode)
  const content = requireText(request.content, 'content')
  const target = memoryPathOf(company, request.path)
  return withLock(stateRootOf(company.workspacePath), async () => {
    const state = await readRegistry(company)
    if (state.brain?.sessionId !== agent.session.id) {
      throw new Error('only the Company Brain can write company memory')
    }
    const additionBytes = Buffer.byteLength(content, 'utf8')
    if (additionBytes > MAX_MEMORY_BYTES) {
      throw new Error(`content must be at most ${MAX_MEMORY_BYTES} bytes`)
    }
    await ensureLayout(company)
    await fs.mkdir(path.dirname(target.absolute), { recursive: true })
    let bytes = 0
    if (mode === 'replace') {
      const existing = await fs.lstat(target.absolute).catch(error => {
        if (error?.code === 'ENOENT') return undefined
        throw error
      })
      if (existing !== undefined && !existing.isFile()) {
        throw new Error(`memory file "${target.relative}" is not a regular file`)
      }
      await writeTextAtomic(target.absolute, content)
      bytes = additionBytes
    } else {
      let existingSize = 0
      const existing = await fs.lstat(target.absolute).catch(error => {
        if (error?.code === 'ENOENT') return undefined
        throw error
      })
      if (existing !== undefined) {
        if (!existing.isFile()) throw new Error(`memory file "${target.relative}" is not a regular file`)
        existingSize = existing.size
      }
      const prefix = existingSize > 0 ? '\n' : ''
      const total = existingSize + Buffer.byteLength(prefix + content, 'utf8')
      if (total > MAX_MEMORY_BYTES) {
        throw new Error(`appending would make "${target.relative}" larger than ${MAX_MEMORY_BYTES} bytes`)
      }
      await fs.appendFile(target.absolute, `${prefix}${content}`, 'utf8')
      bytes = total
    }
    return { path: target.relative, mode, bytes }
  })
}

/** Build all tool definitions for one plugin instance. */
function buildTools(ctx) {
  return [
    {
      name: 'company_directory',
      description:
        'List the Company Brain organization for this session\'s workspace: the bound brain, registered '
        + 'orchestrators with their missions and live running state, and optionally unregistered sessions. '
        + 'Use the returned session ids and orchestrator names with the other company tools.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          include_unregistered: {
            type: 'boolean',
            description: 'Include ordinary workspace sessions that are neither the brain nor registered orchestrators.',
          },
        },
      },
      output: { schema: DIRECTORY_OUTPUT, render: (_args, value) => renderDirectory(value) },
      execute: (args, exec) => executeDirectory(ctx, args, exec),
    },
    {
      name: 'company_bind_brain',
      description:
        'Make this session the Company Brain for its workspace. Other root sessions will address it through '
        + 'company_ask and company_report. If a different brain is already bound, pass replace: true.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          replace: {
            type: 'boolean',
            description: 'Replace an existing different brain binding. Defaults to false.',
          },
        },
      },
      output: { schema: BIND_OUTPUT, render: (_args, value) => renderBind(value) },
      execute: (args, exec) => executeBindBrain(ctx, args, exec),
    },
    {
      name: 'company_register',
      description:
        'Register a session as an orchestrator in this workspace with a unique name and a mission. '
        + 'Defaults to the calling session; only the current Company Brain may register another session by '
        + 'session_id. Use this to enroll existing orchestrator sessions.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          name: {
            type: 'string',
            description: 'Unique human-readable orchestrator name used for delegation.',
          },
          mission: {
            type: 'string',
            description: 'What this orchestrator is responsible for.',
          },
          session_id: {
            type: 'string',
            description: 'Existing session to register; defaults to the calling session. Another session requires the brain.',
          },
        },
        required: ['name', 'mission'],
      },
      output: { schema: REGISTER_OUTPUT, render: (_args, value) => renderRegister(value) },
      execute: (args, exec) => executeRegister(ctx, args, exec),
    },
    {
      name: 'company_unregister',
      description:
        'Remove an orchestrator registration from this workspace. Defaults to the calling session; only the '
        + 'Company Brain may remove another session. Pass archive: true (brain, idle session) to also archive '
        + 'the session. This does not delete the session.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          session_id: {
            type: 'string',
            description: 'Registered orchestrator to remove; defaults to the calling session.',
          },
          archive: {
            type: 'boolean',
            description: 'Brain only: after unregistering, archive the target session when it is idle. Defaults to false.',
          },
        },
      },
      output: { schema: UNREGISTER_OUTPUT, render: (_args, value) => renderUnregister(value) },
      execute: (args, exec) => executeUnregister(ctx, args, exec),
    },
    {
      name: 'company_create_orchestrator',
      description:
        'Brain only. Create a new ordinary session in this workspace, name it, and register it as an '
        + 'orchestrator. The new session is blank; give it work with company_delegate.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          name: {
            type: 'string',
            description: 'Unique orchestrator name, also used as the new session title.',
          },
          mission: {
            type: 'string',
            description: 'What the new orchestrator is responsible for.',
          },
          agent_preset: {
            type: 'string',
            description: 'Optional DSH agent preset id for the new session; omit for the profile default.',
          },
        },
        required: ['name', 'mission'],
      },
      output: { schema: CREATE_ORCHESTRATOR_OUTPUT, render: (_args, value) => renderCreateOrchestrator(value) },
      execute: (args, exec) => executeCreateOrchestrator(ctx, args, exec),
    },
    {
      name: 'company_ask',
      description:
        'Ask the Company Brain a question. Any root session other than the brain may use this. The brain '
        + 'receives an agent relay message and can answer with company_reply. The call does not wait for the reply.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          message: {
            type: 'string',
            description: 'Question or request for the Company Brain. Markdown is passed through as written.',
          },
        },
        required: ['message'],
      },
      output: { schema: DELIVERY_OUTPUT, render: (_args, value) => renderDelivery(value) },
      execute: (args, exec) => executeAsk(ctx, args, exec),
    },
    {
      name: 'company_report',
      description:
        'Report progress, results, or blockers to the Company Brain. Only a registered orchestrator may use '
        + 'this. The brain receives an agent relay message.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          message: {
            type: 'string',
            description: 'Progress, result, or blocker to report. Markdown is passed through as written.',
          },
        },
        required: ['message'],
      },
      output: { schema: DELIVERY_OUTPUT, render: (_args, value) => renderDelivery(value) },
      execute: (args, exec) => executeReport(ctx, args, exec),
    },
    {
      name: 'company_reply',
      description:
        'Brain only. Send a direct reply to a session in this workspace, for example the session named in a '
        + 'company_ask or company_report. The target wakes with a relay message.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          session_id: {
            type: 'string',
            description: 'Ordinary session in this workspace to reply to.',
          },
          message: {
            type: 'string',
            description: 'Reply text. Markdown is passed through as written.',
          },
        },
        required: ['session_id', 'message'],
      },
      output: { schema: DELIVERY_OUTPUT, render: (_args, value) => renderDelivery(value) },
      execute: (args, exec) => executeReply(ctx, args, exec),
    },
    {
      name: 'company_delegate',
      description:
        'Brain only. Send a task to a registered orchestrator by its unique name. The target wakes with a '
        + 'relay message and is asked to report back with company_report.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          orchestrator: {
            type: 'string',
            description: 'Registered orchestrator name from company_directory.',
          },
          task: {
            type: 'string',
            description: 'Task or instruction for the orchestrator. Markdown is passed through as written.',
          },
        },
        required: ['orchestrator', 'task'],
      },
      output: { schema: DELIVERY_OUTPUT, render: (_args, value) => renderDelivery(value) },
      execute: (args, exec) => executeDelegate(ctx, args, exec),
    },
    {
      name: 'company_broadcast',
      description:
        'Brain only. Send one message to every registered orchestrator in this workspace. Returns per-target '
        + 'delivery results.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          message: {
            type: 'string',
            description: 'Announcement for all registered orchestrators. Markdown is passed through as written.',
          },
        },
        required: ['message'],
      },
      output: { schema: BROADCAST_OUTPUT, render: (_args, value) => renderBroadcast(value) },
      execute: (args, exec) => executeBroadcast(ctx, args, exec),
    },
    {
      name: 'company_memory_search',
      description:
        'Search this workspace\'s shared company memory (Markdown files) for text. Returns matching files '
        + 'with a short snippet. Any root session may search.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          query: {
            type: 'string',
            description: 'Text to search for. All whitespace-separated terms must occur in a file.',
          },
          limit: {
            type: 'integer',
            description: `Maximum matching files to return; defaults to ${MEMORY_SEARCH_DEFAULT_LIMIT}, at most ${MEMORY_SEARCH_MAX_LIMIT}.`,
          },
        },
        required: ['query'],
      },
      output: { schema: MEMORY_SEARCH_OUTPUT, render: (_args, value) => renderMemorySearch(value) },
      execute: (args, exec) => executeMemorySearch(ctx, args, exec),
    },
    {
      name: 'company_memory_list',
      description:
        'List the Markdown files in this workspace\'s shared company memory with titles, byte sizes, and '
        + 'update times. Any root session may list.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {},
      },
      output: { schema: MEMORY_LIST_OUTPUT, render: (_args, value) => renderMemoryList(value) },
      execute: (args, exec) => executeMemoryList(ctx, args, exec),
    },
    {
      name: 'company_memory_read',
      description:
        'Read one Markdown file from this workspace\'s shared company memory. Any root session may read.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          path: {
            type: 'string',
            description: 'Memory-relative path, such as "decisions/pricing.md".',
          },
        },
        required: ['path'],
      },
      output: { schema: MEMORY_READ_OUTPUT, render: (_args, value) => renderMemoryRead(value) },
      execute: (args, exec) => executeMemoryRead(ctx, args, exec),
    },
    {
      name: 'company_memory_write',
      description:
        'Brain only. Create, append to, or replace a Markdown file in this workspace\'s shared company '
        + 'memory. Use it for durable decisions, priorities, standards, and glossary entries.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          path: {
            type: 'string',
            description: 'Memory-relative path ending in .md; parent folders are created as needed.',
          },
          content: {
            type: 'string',
            description: 'Markdown text to write. Keep each file at most 64 KiB.',
          },
          mode: {
            type: 'string',
            enum: ['append', 'replace'],
            description: 'append (default) adds after a newline; replace overwrites the file.',
          },
        },
        required: ['path', 'content'],
      },
      output: { schema: MEMORY_WRITE_OUTPUT, render: (_args, value) => renderMemoryWrite(value) },
      execute: (args, exec) => executeMemoryWrite(ctx, args, exec),
    },
  ]
}

/**
 * Register the company tools on the profile-wide tool layer. They are hidden
 * from delegated subagents and re-check root identity on execution.
 * @param ctx - plugin context carrying tools, Sessions, Workspaces, and subagents.
 */
export function apply(ctx) {
  const when = rootOnly(ctx)
  for (const definition of buildTools(ctx)) {
    ctx.tools.register(definition, { when })
  }
}
