import { test } from 'node:test'
import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { apply, inject, name } from '../index.js'

const WORKSPACE_ID = 'workspace-1'

const SCHEMA_KEYS = new Set([
  'type', 'oneOf', 'properties', 'required', 'additionalProperties', 'items', 'enum', 'const',
  'description', 'title', 'default', 'examples',
])
const SCHEMA_TYPES = new Set(['object', 'array', 'string', 'number', 'integer', 'boolean', 'null'])

function assertSupportedSchema(schema, at = 'schema') {
  assert.equal(typeof schema, 'object', `${at} must be an object`)
  assert.ok(schema !== null && !Array.isArray(schema), `${at} must be an object`)
  for (const key of Object.keys(schema)) {
    assert.ok(SCHEMA_KEYS.has(key), `${at} uses unsupported keyword ${key}`)
  }
  if (schema.type !== undefined) {
    assert.ok(SCHEMA_TYPES.has(schema.type), `${at}.type must be a supported type`)
  }
  if (schema.properties !== undefined) {
    assert.equal(schema.type, 'object', `${at}.properties requires object type`)
    assert.equal(typeof schema.properties, 'object', `${at}.properties must be an object`)
    for (const [key, child] of Object.entries(schema.properties)) {
      assertSupportedSchema(child, `${at}.properties.${key}`)
    }
  }
  if (schema.required !== undefined) {
    assert.equal(schema.type, 'object', `${at}.required requires object type`)
    assert.ok(Array.isArray(schema.required), `${at}.required must be an array`)
    for (const key of schema.required) {
      assert.equal(typeof key, 'string', `${at}.required entries must be strings`)
      assert.ok(schema.properties !== undefined && key in schema.properties, `${at}.required names ${key} not in properties`)
    }
  }
  if (schema.additionalProperties !== undefined) {
    assert.equal(schema.type, 'object', `${at}.additionalProperties requires object type`)
    assert.equal(typeof schema.additionalProperties, 'boolean', `${at}.additionalProperties must be boolean`)
  }
  if (schema.items !== undefined) {
    assert.equal(schema.type, 'array', `${at}.items requires array type`)
    assertSupportedSchema(schema.items, `${at}.items`)
  }
  if (schema.enum !== undefined) {
    assert.ok(Array.isArray(schema.enum) && schema.enum.length > 0, `${at}.enum must be a non-empty array`)
  }
  if (schema.oneOf !== undefined) {
    assert.ok(Array.isArray(schema.oneOf) && schema.oneOf.length >= 2, `${at}.oneOf needs two branches`)
    for (const [index, child] of schema.oneOf.entries()) {
      assertSupportedSchema(child, `${at}.oneOf[${index}]`)
    }
  }
}

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function schemaErrors(schema, value, at = 'value', errors = []) {
  if (schema.type !== undefined) {
    const typeOk = {
      object: isPlainObject(value),
      array: Array.isArray(value),
      string: typeof value === 'string',
      number: typeof value === 'number' && Number.isFinite(value),
      integer: Number.isInteger(value),
      boolean: typeof value === 'boolean',
      null: value === null,
    }[schema.type]
    if (!typeOk) {
      errors.push(`${at} expected ${schema.type}`)
      return errors
    }
  }
  if (schema.enum !== undefined && !schema.enum.includes(value)) {
    errors.push(`${at} not in enum`)
  }
  if (schema.type === 'object' && isPlainObject(value)) {
    for (const key of schema.required ?? []) {
      if (!Object.hasOwn(value, key) || value[key] === undefined) errors.push(`${at}.${key} missing`)
    }
    const properties = schema.properties ?? {}
    for (const [key, child] of Object.entries(properties)) {
      if (Object.hasOwn(value, key) && value[key] !== undefined) {
        schemaErrors(child, value[key], `${at}.${key}`, errors)
      }
    }
    if (schema.additionalProperties === false) {
      for (const key of Object.keys(value)) {
        if (!(key in properties)) errors.push(`${at}.${key} is not declared`)
      }
    }
  }
  if (schema.type === 'array' && Array.isArray(value) && schema.items !== undefined) {
    for (const [index, entry] of value.entries()) {
      schemaErrors(schema.items, entry, `${at}[${index}]`, errors)
    }
  }
  return errors
}

function assertOutput(def, value) {
  const errors = schemaErrors(def.output.schema, value)
  assert.deepEqual(errors, [], `output of ${def.name} does not match its schema`)
}

function createHarness(root, { workspace = true } = {}) {
  const harness = {
    root,
    definitions: new Map(),
    delivered: [],
    createCalls: [],
    renameCalls: [],
    archiveCalls: [],
    archiveFailures: new Set(),
    sessions: [],
    agents: new Map(),
    rootParents: new Map(),
    archived: [],
    workspaces: [],
    resolveAgentOverride: null,
  }
  harness.workspace = workspace ? { id: WORKSPACE_ID, path: root, sessionIds: [] } : undefined
  if (harness.workspace !== undefined) harness.workspaces.push(harness.workspace)

  const ctx = {
    tools: {
      register(definition, options) {
        harness.definitions.set(definition.name, { definition, when: options?.when })
      },
    },
    subagents: {
      rootOf(agent) { return harness.rootParents.get(agent) ?? agent },
    },
    workspaceRegistry: {
      get archivedSessionIds() { return harness.archived },
      list() { return harness.workspaces },
      async archiveSession(sessionId) {
        harness.archiveCalls.push(sessionId)
        if (harness.archiveFailures.has(sessionId)) throw new Error('session is active')
        if (!harness.sessions.some(item => item.sessionId === sessionId)) throw new Error('unknown session')
        if (!harness.archived.includes(sessionId)) harness.archived.push(sessionId)
      },
    },
    sessionController: {
      async list() {
        return { items: harness.sessions }
      },
      async resolveAgent(sessionId) {
        if (harness.resolveAgentOverride !== null) {
          const result = await harness.resolveAgentOverride(sessionId)
          if (result !== undefined) return result
        }
        if (!harness.agents.has(sessionId)) return { error: new Error('missing session') }
        return {
          agent: {
            steer(message) {
              harness.delivered.push({ sessionId, message })
            },
          },
        }
      },
      async create(request) {
        harness.createCalls.push(request)
        if (request.agentPreset === 'missing-preset') throw new Error('unknown preset')
        const id = `session-created-${harness.createCalls.length}`
        const workspace = harness.workspaces.find(item => item.id === request.workspaceId)
        const cwd = workspace === undefined ? request.cwd : workspace.path
        harness.agents.set(id, { session: { id, header: { cwd } } })
        harness.sessions.push({
          sessionId: id,
          origin: 'ordinary',
          running: false,
          updatedAt: Date.now(),
          cwd,
          projections: { values: { title: 'New Session' } },
        })
        if (workspace !== undefined) workspace.sessionIds.push(id)
        return { sessionId: id, ...(request.agentPreset === undefined ? {} : { agentPreset: request.agentPreset }) }
      },
      async rename(request) {
        harness.renameCalls.push(request)
        const session = harness.sessions.find(item => item.sessionId === request.sessionId)
        if (session !== undefined) session.projections.values.title = request.title
        return { title: request.title, seq: 1 }
      },
    },
  }
  harness.ctx = ctx
  apply(ctx)
  return harness
}

function addAgent(harness, id, options = {}) {
  const {
    title,
    cwd = harness.root,
    member = true,
    running = false,
    origin = 'ordinary',
    parent,
  } = options
  const agent = { session: { id, header: { cwd } } }
  harness.agents.set(id, agent)
  harness.sessions.push({
    sessionId: id,
    origin,
    running,
    updatedAt: Date.now(),
    cwd,
    ...(title === undefined ? {} : { projections: { values: { title } } }),
  })
  if (member && harness.workspace !== undefined) harness.workspace.sessionIds.push(id)
  if (parent !== undefined) harness.rootParents.set(agent, parent)
  return agent
}

async function setupWorld(t, options = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'company-brain-test-'))
  t.after(async () => {
    await fs.rm(root, { recursive: true, force: true })
  })
  return createHarness(root, options)
}

async function call(harness, toolName, args, agent) {
  const entry = harness.definitions.get(toolName)
  assert.ok(entry !== undefined, `tool ${toolName} is registered`)
  const value = await entry.definition.execute(args, {
    agent,
    signal: new AbortController().signal,
  })
  assertOutput(entry.definition, value)
  return value
}

async function rejects(harness, toolName, args, agent, pattern) {
  await assert.rejects(
    () => call(harness, toolName, args, agent),
    pattern === undefined ? undefined : pattern,
  )
}

function stateFile(root) {
  return path.join(root, '.dsh', 'company-brain', 'registry.json')
}

test('exports, tool registration, activation condition, and schema subset', async (t) => {
  const harness = await setupWorld(t)
  assert.equal(name, 'company-brain')
  assert.deepEqual(inject, ['tools', 'sessionController', 'workspaceRegistry', 'subagents'])
  assert.deepEqual([...harness.definitions.keys()].sort(), [
    'company_ask',
    'company_bind_brain',
    'company_broadcast',
    'company_create_orchestrator',
    'company_delegate',
    'company_directory',
    'company_memory_list',
    'company_memory_read',
    'company_memory_search',
    'company_memory_write',
    'company_register',
    'company_reply',
    'company_report',
    'company_unregister',
  ])
  for (const entry of harness.definitions.values()) {
    assert.equal(typeof entry.when, 'function')
    assertSupportedSchema(entry.definition.parameters, `${entry.definition.name}.parameters`)
    assertSupportedSchema(entry.definition.output.schema, `${entry.definition.name}.output`)
    assert.equal(entry.definition.parameters.type, 'object')
    assert.equal(entry.definition.output.schema.type, 'object')
  }
  const root = addAgent(harness, 'session-root', { title: 'Root' })
  const subagent = addAgent(harness, 'session-sub', { title: 'Sub', member: false, origin: 'subagent', parent: root })
  const entry = harness.definitions.get('company_directory')
  assert.equal(entry.when({ agent: root }), true)
  assert.equal(entry.when({ agent: subagent }), false)
  assert.equal(entry.when({ agent: undefined }), false)
  await rejects(harness, 'company_directory', {}, subagent, /root agent/)
})

test('bind, replace, directory, and root-only execution', async (t) => {
  const harness = await setupWorld(t)
  const brain = addAgent(harness, 'session-brain', { title: 'Boss' })
  const other = addAgent(harness, 'session-other', { title: 'Other' })
  const subagent = addAgent(harness, 'session-subagent', { title: 'Sub', member: false, origin: 'subagent', parent: brain })

  const before = await call(harness, 'company_directory', {}, other)
  assert.equal(before.caller_role, 'member')
  assert.equal(before.brain, undefined)

  const first = await call(harness, 'company_bind_brain', {}, brain)
  assert.equal(first.changed, true)
  assert.equal(first.bound, true)
  assert.match(entryText(harness, 'company_bind_brain', first), /now the Company Brain/)

  const again = await call(harness, 'company_bind_brain', {}, brain)
  assert.equal(again.changed, false)

  await rejects(harness, 'company_bind_brain', {}, other, /already the Company Brain/)
  const replaced = await call(harness, 'company_bind_brain', { replace: true }, other)
  assert.equal(replaced.changed, true)
  assert.equal(replaced.previous_brain, 'session-brain')

  const asOther = await call(harness, 'company_directory', {}, other)
  assert.equal(asOther.caller_role, 'brain')
  assert.equal(asOther.brain.session_id, 'session-other')
  assert.equal(asOther.brain.available, true)

  const asOld = await call(harness, 'company_directory', {}, brain)
  assert.equal(asOld.caller_role, 'member')
  assert.equal(asOld.brain.session_id, 'session-other')

  const stored = JSON.parse(await fs.readFile(stateFile(harness.root), 'utf8'))
  assert.equal(stored.version, 1)
  assert.equal(stored.brain.sessionId, 'session-other')
  assert.deepEqual(stored.orchestrators, [])

  await rejects(harness, 'company_directory', {}, subagent, /root agent/)
})

test('register, update, unregister, validation, and duplicate names', async (t) => {
  const harness = await setupWorld(t)
  const brain = addAgent(harness, 'session-brain', { title: 'Boss' })
  const ops = addAgent(harness, 'session-ops', { title: 'Ops' })
  const member = addAgent(harness, 'session-member', { title: 'Member' })
  await call(harness, 'company_bind_brain', {}, brain)

  const self = await call(harness, 'company_register', { name: 'Ops', mission: 'Own operations' }, ops)
  assert.equal(self.created, true)

  await rejects(
    harness,
    'company_register',
    { name: 'X', mission: 'Y', session_id: 'session-ops' },
    member,
    /only the Company Brain/,
  )
  await rejects(
    harness,
    'company_register',
    { name: 'Boss', mission: 'Nope', session_id: 'session-brain' },
    brain,
    /cannot also be registered/,
  )
  await rejects(
    harness,
    'company_register',
    { name: 'Missing', mission: 'Nope', session_id: 'session-nope' },
    brain,
    /not an ordinary session/,
  )
  await rejects(harness, 'company_register', { name: ' ', mission: 'X' }, member, /name must be/)

  const byBrain = await call(
    harness,
    'company_register',
    { name: 'Payments', mission: 'Own payments', session_id: 'session-member' },
    brain,
  )
  assert.equal(byBrain.created, true)
  await rejects(
    harness,
    'company_register',
    { name: 'ops', mission: 'Duplicate', session_id: 'session-member' },
    brain,
    /already named/,
  )

  const updated = await call(harness, 'company_register', { name: 'Operations', mission: 'Own operations and SRE' }, ops)
  assert.equal(updated.created, false)
  const dir = await call(harness, 'company_directory', {}, member)
  assert.deepEqual(dir.orchestrators.map(row => row.name), ['Operations', 'Payments'])

  await rejects(
    harness,
    'company_unregister',
    { session_id: 'session-ops' },
    member,
    /only the Company Brain/,
  )
  const removed = await call(harness, 'company_unregister', { session_id: 'session-ops' }, brain)
  assert.equal(removed.removed, true)
  const removedAgain = await call(harness, 'company_unregister', { session_id: 'session-ops' }, brain)
  assert.equal(removedAgain.removed, false)
  await rejects(harness, 'company_unregister', {}, brain, /not an orchestrator/)
  const selfRemoved = await call(harness, 'company_unregister', {}, member)
  assert.equal(selfRemoved.removed, true)

  await call(
    harness,
    'company_register',
    { name: 'Payments', mission: 'Own payments', session_id: 'session-member' },
    brain,
  )
  await rejects(harness, 'company_unregister', { archive: true }, member, /cannot archive its own session/)
  harness.archiveFailures.add('session-member')
  await rejects(
    harness,
    'company_unregister',
    { session_id: 'session-member', archive: true },
    brain,
    /could not archive session "session-member": session is active/,
  )
  const stillRegistered = await call(harness, 'company_directory', {}, brain)
  assert.equal(stillRegistered.orchestrators.some(row => row.session_id === 'session-member'), true)
  harness.archiveFailures.delete('session-member')
  const archived = await call(
    harness,
    'company_unregister',
    { session_id: 'session-member', archive: true },
    brain,
  )
  assert.equal(archived.removed, true)
  assert.equal(archived.archived, true)
  assert.equal(harness.archived.includes('session-member'), true)
  const gone = await call(harness, 'company_directory', {}, brain)
  assert.equal(gone.orchestrators.some(row => row.session_id === 'session-member'), false)
  await rejects(
    harness,
    'company_unregister',
    { session_id: 'session-member', archive: true },
    brain,
    /not a registered orchestrator/,
  )
})

test('create orchestrator creates, names, registers, and enforces brain role', async (t) => {
  const harness = await setupWorld(t)
  const brain = addAgent(harness, 'session-brain', { title: 'Boss' })
  const member = addAgent(harness, 'session-member', { title: 'Member' })
  await call(harness, 'company_bind_brain', {}, brain)

  await rejects(
    harness,
    'company_create_orchestrator',
    { name: 'New Ops', mission: 'Run operations' },
    member,
    /only the Company Brain/,
  )
  const created = await call(
    harness,
    'company_create_orchestrator',
    { name: 'New Ops', mission: 'Run operations', agent_preset: 'standard' },
    brain,
  )
  assert.equal(created.renamed, true)
  assert.equal(created.agent_preset, 'standard')
  assert.equal(created.title, 'New Ops')
  assert.deepEqual(harness.createCalls.at(-1), {
    workspaceId: WORKSPACE_ID,
    agentPreset: 'standard',
  })
  assert.deepEqual(harness.renameCalls.at(-1), {
    sessionId: created.session_id,
    title: 'New Ops',
  })

  const dir = await call(harness, 'company_directory', {}, brain)
  const row = dir.orchestrators.find(item => item.session_id === created.session_id)
  assert.equal(row.name, 'New Ops')
  assert.equal(row.available, true)
  assert.equal(row.title, 'New Ops')

  await rejects(
    harness,
    'company_create_orchestrator',
    { name: 'New Ops', mission: 'Duplicate' },
    brain,
    /already named/,
  )
  await rejects(
    harness,
    'company_create_orchestrator',
    { name: 'Broken', mission: 'Fail preset', agent_preset: 'missing-preset' },
    brain,
    /could not create an orchestrator session/,
  )
})

test('ask, report, delegate, reply, and broadcast deliver relay messages', async (t) => {
  const harness = await setupWorld(t)
  const brain = addAgent(harness, 'session-brain', { title: 'Boss' })
  const ops = addAgent(harness, 'session-ops', { title: 'Ops session' })
  const second = addAgent(harness, 'session-second', { title: 'Second session' })
  const member = addAgent(harness, 'session-member', { title: 'Member session' })
  const outsider = addAgent(harness, 'session-outsider', { title: 'Outsider', member: false })
  await call(harness, 'company_bind_brain', {}, brain)
  await call(harness, 'company_register', { name: 'Ops', mission: 'Operations' }, ops)
  await call(harness, 'company_register', { name: 'Second', mission: 'Second mission' }, second)

  const ask = await call(harness, 'company_ask', { message: 'What is our deploy policy?' }, member)
  assert.equal(ask.session_id, 'session-brain')
  assert.equal(ask.target_name, 'Company Brain')
  let delivery = harness.delivered.at(-1)
  assert.equal(delivery.sessionId, 'session-brain')
  assert.equal(delivery.message.role, 'user')
  assert.equal(delivery.message.source.kind, 'agent-message')
  assert.equal(delivery.message.source.form, 'relay')
  assert.equal(delivery.message.source.senderSessionId, 'session-member')
  assert.match(delivery.message.content[0].text, /Agent Member session \(session session-member\) asks the Company Brain/)
  assert.match(delivery.message.content[0].text, /company_reply with session_id "session-member"/)
  assert.equal(Object.isFrozen(delivery.message), true)
  assert.equal(Object.isFrozen(delivery.message.content), true)

  const report = await call(harness, 'company_report', { message: 'Deploy is green.' }, ops)
  assert.equal(report.session_id, 'session-brain')
  delivery = harness.delivered.at(-1)
  assert.match(delivery.message.content[0].text, /Orchestrator Ops \(session session-ops\) reports to the Company Brain/)
  assert.match(delivery.message.content[0].text, /company_reply/)

  await rejects(harness, 'company_report', { message: 'I am not registered.' }, member, /registered orchestrator/)
  await rejects(harness, 'company_ask', { message: 'Self ask.' }, brain, /cannot ask itself/)
  await rejects(harness, 'company_ask', { message: 'Hello' }, outsider, /belong to a DSH workspace/)

  const delegation = await call(
    harness,
    'company_delegate',
    { orchestrator: 'ops', task: 'Ship the release.' },
    brain,
  )
  assert.equal(delegation.session_id, 'session-ops')
  assert.equal(delegation.target_name, 'Ops')
  delivery = harness.delivered.at(-1)
  assert.equal(delivery.message.source.senderSessionId, 'session-brain')
  assert.match(delivery.message.content[0].text, /delegated a task to orchestrator Ops/)
  assert.match(delivery.message.content[0].text, /company_report/)
  await rejects(harness, 'company_delegate', { orchestrator: 'Ops', task: 'No' }, member, /only the Company Brain/)
  await rejects(harness, 'company_delegate', { orchestrator: 'Nope', task: 'X' }, brain, /no registered orchestrator named/)

  const reply = await call(harness, 'company_reply', { session_id: 'session-member', message: 'Deploy is allowed.' }, brain)
  assert.equal(reply.session_id, 'session-member')
  assert.equal(reply.target_name, 'Member session')
  delivery = harness.delivered.at(-1)
  assert.match(delivery.message.content[0].text, /Company Brain \(session session-brain\) replied/)
  assert.match(delivery.message.content[0].text, /company_ask/)
  await rejects(harness, 'company_reply', { session_id: 'session-member', message: 'No' }, member, /only the Company Brain/)
  await rejects(harness, 'company_reply', { session_id: 'session-outsider', message: 'No' }, brain, /not an ordinary session/)
  await rejects(harness, 'company_reply', { session_id: 'session-brain', message: 'No' }, brain, /reply to itself/)

  const broadcast = await call(harness, 'company_broadcast', { message: 'Freeze at noon.' }, brain)
  assert.equal(broadcast.total, 2)
  assert.equal(broadcast.delivered_count, 2)
  assert.deepEqual(broadcast.results.map(result => result.delivered), [true, true])
  const broadcastDeliveries = harness.delivered.slice(-2)
  assert.deepEqual(new Set(broadcastDeliveries.map(item => item.sessionId)), new Set(['session-ops', 'session-second']))
  assert.notEqual(broadcastDeliveries[0].message.id, broadcastDeliveries[1].message.id)
  await rejects(harness, 'company_broadcast', { message: 'No' }, member, /only the Company Brain/)

  const secondDeliveryBefore = harness.delivered.length
  harness.resolveAgentOverride = async sessionId => (sessionId === 'session-second'
    ? { error: new Error('offline') }
    : undefined)
  const partial = await call(harness, 'company_broadcast', { message: 'Check in.' }, brain)
  assert.equal(partial.total, 2)
  assert.equal(partial.delivered_count, 1)
  assert.match(partial.results.find(row => row.session_id === 'session-second').error, /offline/)
  assert.equal(harness.delivered.length, secondDeliveryBefore + 1)
})

test('directory shows unregistered members, hides archived and subagent sessions', async (t) => {
  const harness = await setupWorld(t)
  const brain = addAgent(harness, 'session-brain', { title: 'Boss' })
  const member = addAgent(harness, 'session-member', { title: 'Member' })
  const archivedAgent = addAgent(harness, 'session-archived', { title: 'Archived' })
  const subAgent = addAgent(harness, 'session-sub', { title: 'Child', origin: 'subagent', parent: member })
  harness.archived.push('session-archived')
  await call(harness, 'company_bind_brain', {}, brain)
  await call(harness, 'company_register', { name: 'Ops', mission: 'Operations' }, member)
  const dir = await call(harness, 'company_directory', { include_unregistered: true }, brain)
  assert.equal(dir.orchestrators.length, 1)
  assert.equal(dir.unregistered.some(row => row.session_id === 'session-archived'), false)
  assert.equal(dir.unregistered.some(row => row.session_id === 'session-sub'), false)
  assert.equal(dir.unregistered.some(row => row.session_id === 'session-member'), false)
  assert.equal(dir.unregistered.some(row => row.session_id === 'session-brain'), false)

  const outsider = addAgent(harness, 'session-outsider', { title: 'Outside', member: false })
  const dirAgain = await call(harness, 'company_directory', { include_unregistered: true }, brain)
  assert.equal(dirAgain.unregistered.some(row => row.session_id === outsider.session.id), false)
  assert.equal(archivedAgent.session.id, 'session-archived')
  assert.equal(subAgent.session.id, 'session-sub')
})

test('memory operations', async (t) => {
  const harness = await setupWorld(t)
  const brain = addAgent(harness, 'session-brain', { title: 'Boss' })
  const member = addAgent(harness, 'session-member', { title: 'Member' })
  await call(harness, 'company_bind_brain', {}, brain)

  const empty = await call(harness, 'company_memory_search', { query: 'anything' }, member)
  assert.equal(empty.total, 0)
  const emptyList = await call(harness, 'company_memory_list', {}, member)
  assert.deepEqual(emptyList.files, [])

  await rejects(harness, 'company_memory_write', { path: 'notes.md', content: 'No access.' }, member, /only the Company Brain/)
  await rejects(harness, 'company_memory_write', { path: '../escape.md', content: 'No.' }, brain, /inside the company memory/)
  await rejects(harness, 'company_memory_write', { path: '/tmp/escape.md', content: 'No.' }, brain, /relative/)
  await rejects(harness, 'company_memory_write', { path: 'notes.txt', content: 'No.' }, brain, /\.md/)
  await rejects(harness, 'company_memory_write', { path: 'notes.md', content: 'a'.repeat(64 * 1024 + 1) }, brain, /at most/)

  const write = await call(
    harness,
    'company_memory_write',
    { path: 'memory/decisions/pricing.md', content: '# Pricing\n\nWe keep prices stable.' },
    brain,
  )
  assert.equal(write.path, 'decisions/pricing.md')
  assert.equal(write.mode, 'append')
  assert.equal(write.bytes, Buffer.byteLength('# Pricing\n\nWe keep prices stable.'))

  const append = await call(
    harness,
    'company_memory_write',
    { path: 'decisions/pricing.md', content: 'Second note.', mode: 'append' },
    brain,
  )
  assert.equal(append.mode, 'append')

  const read = await call(harness, 'company_memory_read', { path: 'decisions/pricing.md' }, member)
  assert.equal(read.truncated, false)
  assert.match(read.content, /Second note\./)

  const list = await call(harness, 'company_memory_list', {}, member)
  assert.equal(list.total, 1)
  assert.equal(list.files[0].path, 'decisions/pricing.md')
  assert.equal(list.files[0].title, 'Pricing')

  const search = await call(harness, 'company_memory_search', { query: 'prices stable' }, member)
  assert.equal(search.total, 1)
  assert.equal(search.matches[0].path, 'decisions/pricing.md')
  assert.equal(search.matches[0].title, 'Pricing')
  assert.ok(search.matches[0].line >= 1)
  assert.match(search.matches[0].snippet, /prices stable/i)
  await rejects(harness, 'company_memory_search', { query: '' }, member, /query must be/)
  await rejects(harness, 'company_memory_search', { query: 'x', limit: 0 }, member, /limit must be/)
  await rejects(harness, 'company_memory_search', { query: 'x', limit: 51 }, member, /limit must be/)
  await rejects(harness, 'company_memory_read', { path: 'missing.md' }, member, /does not exist/)
  await rejects(harness, 'company_memory_read', { path: '../secret.md' }, member, /inside the company memory/)
  await rejects(harness, 'company_memory_read', { path: 'notes.txt' }, member, /\.md/)

  const replace = await call(
    harness,
    'company_memory_write',
    { path: 'decisions/pricing.md', content: '# Pricing\n\nReplaced.', mode: 'replace' },
    brain,
  )
  assert.equal(replace.mode, 'replace')
  const replaced = await call(harness, 'company_memory_read', { path: 'decisions/pricing.md' }, brain)
  assert.equal(replaced.content, '# Pricing\n\nReplaced.')

  await rejects(
    harness,
    'company_memory_write',
    { path: 'decisions/pricing.md', content: 'b'.repeat(64 * 1024), mode: 'append' },
    brain,
    /larger than/,
  )

  const oversized = path.join(harness.root, '.dsh', 'company-brain', 'memory', 'oversized.md')
  await fs.writeFile(oversized, `${'x'.repeat(64 * 1024)}tail`, 'utf8')
  const truncated = await call(harness, 'company_memory_read', { path: 'oversized.md' }, brain)
  assert.equal(truncated.truncated, true)
  assert.equal(Buffer.byteLength(truncated.content), 64 * 1024)
})

test('company tools require workspace membership', async (t) => {
  const harness = await setupWorld(t)
  const ungrouped = addAgent(harness, 'session-ungrouped', { title: 'Ungrouped', member: false })
  await rejects(harness, 'company_directory', {}, ungrouped, /belong to a DSH workspace/)
  await rejects(harness, 'company_bind_brain', {}, ungrouped, /belong to a DSH workspace/)
})

test('message tools reject missing brains and self-targeting', async (t) => {
  const harness = await setupWorld(t)
  const member = addAgent(harness, 'session-member', { title: 'Member' })
  await rejects(harness, 'company_ask', { message: 'Hello' }, member, /no Company Brain is bound/)
  const brain = addAgent(harness, 'session-brain', { title: 'Boss' })
  await call(harness, 'company_bind_brain', {}, brain)
  await rejects(harness, 'company_ask', { message: 'Hello' }, brain, /cannot ask itself/)
})

function entryText(harness, tool, value) {
  const definition = harness.definitions.get(tool).definition
  const blocks = definition.output.render({}, value)
  return blocks.map(block => block.text).join('\n')
}
