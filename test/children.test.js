/**
 * Issue #84: every child reports its outcome to the session that spawned it.
 * These tests drive the real plugin through host lifecycle events and assert
 * the durable report the CEO keeps: one per assignment, addressed to the
 * originating session, distinct per ending, and durable across a restart.
 */
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { apply } from '../index.js'
import { createCompany, writeJson } from '../lib/core.js'
import { WorkspaceHub } from '../lib/hub.js'
import { canonicalRoot, workspaceId } from '../lib/workspace.js'

const homes = []
after(() => {
  for (const home of homes) rmSync(home, { recursive: true, force: true })
})

let harnessWorkspace = null

/**
 * The smallest host the plugin accepts: a tmp home, a tmp workspace, a pinned
 * roster and an event map. A report is only ever read back from disk, so the
 * harness never has to model delivery beyond the events the host would send.
 */
function harness(options = {}) {
  const home = mkdtempSync(join(tmpdir(), 'director-children-'))
  homes.push(home)
  const workspace = mkdtempSync(join(tmpdir(), 'director-children-ws-'))
  homes.push(workspace)
  mkdirSync(join(home, 'agents'), { recursive: true })
  for (const agent of createCompany({ home }).listAgents()) {
    writeJson(join(home, 'agents', `${agent.id}.json`), { ...agent, cwd: workspace })
  }
  const state = {
    tools: [],
    sections: [],
    handlers: new Map(),
    routes: [],
    guard: null,
    children: 0,
    activations: [],
    kanban: { columns: [], cards: [] },
  }
  const ctx = {
    tools: {
      register(definition) {
        state.tools.push(definition)
        return () => {}
      },
      async execute({ calls }) {
        return {
          results: calls.map(call => ({
            callId: call.id,
            result: { isError: false, value: respond(call.name, argsOf(call), state.kanban), content: [] },
          })),
        }
      },
      guard(guard) {
        state.guard = execution => guard(execution)
        return () => {}
      },
    },
    systemPrompt: {
      section(section) {
        state.sections.push(section)
        return () => {}
      },
    },
    on(event, handler) {
      state.handlers.set(event, handler)
    },
    effect(fn) {
      fn()
    },
    webServer: {
      register(route) {
        state.routes.push(route)
        return () => {}
      },
    },
    subagents: {
      rootOf: agent => agent.root ?? agent,
      async startActivation(spec) {
        state.activations.push({ name: spec.name, agentOptions: spec.agentOptions })
        state.children += 1
        const childId = `child-${state.children}`
        return { childId, name: spec.name, result: Promise.resolve({ stopReason: 'completed' }) }
      },
    },
  }
  harnessWorkspace = workspace
  state.defaultAgent = { id: 'agent-harness-tool', session: { id: 'session-harness-tool' }, cwd: workspace }
  const api = apply(ctx, { home, ...options })
  const storeHome = join(canonicalRoot(home), 'workspaces', workspaceId(canonicalRoot(workspace)))
  return { ctx, state, home: storeHome, rootHome: home, workspace, hub: api.hub, company: api.company }
}

function argsOf(call) {
  if (!call?.arguments) return {}
  try {
    return JSON.parse(call.arguments)
  } catch {
    return {}
  }
}

function boardEnvelope(kanban, extra = {}) {
  return { board: { columns: kanban.columns, cards: kanban.cards }, warnings: [], ...extra }
}

function respond(name, args, kanban) {
  if (name === 'kanban_get') return boardEnvelope(kanban, { message: 'Board loaded' })
  if (name === 'kanban_add_card') {
    const card = { id: `card-${kanban.cards.length + 1}`, title: args.title, columnId: args.columnId }
    kanban.cards.push(card)
    return boardEnvelope(kanban, { cardId: card.id, message: 'Card added' })
  }
  if (name === 'kanban_add_comment') return boardEnvelope(kanban, { message: 'Comment added' })
  return boardEnvelope(kanban, { message: 'ok' })
}

function toolOf(state, name) {
  const definition = state.tools.find(item => item.name === name)
  assert.ok(definition, `tool ${name} is registered`)
  return {
    ...definition,
    execute: (args, exec) => definition.execute(args, exec?.agent ? exec : { ...(exec ?? {}), agent: state.defaultAgent }),
  }
}

const parentAgent = (id, workspace) => ({ id: `agent-${id}`, session: { id }, cwd: workspace })

/** Create the parent session and spawn one child under it. */
async function spawnChild({ state, workspace }, parentSessionId) {
  const root = parentAgent(parentSessionId, workspace)
  state.handlers.get('agent/created')({ agent: root, source: 'user' })
  const started = await toolOf(state, 'orchestra_spawn').execute(
    { agent: 'coder', task: 'Implement the health route.' },
    { agent: root, signal: new AbortController().signal },
  )
  assert.equal(started.queued, false)
  return { root, started }
}

const settle = (state, childId, stopReason, text) => {
  state.handlers.get('subagent/end')({
    id: childId,
    stopReason,
    lastAssistantMessage: text ? [{ type: 'text', text }] : [],
  })
}

const placementOf = workspace => ({
  workspaceId: workspaceId(canonicalRoot(workspace)),
  workspaceRoot: canonicalRoot(workspace),
  repositoryRoot: canonicalRoot(workspace),
})

/**
 * Issue #93: the liveness ticker must never take the host down. These tests
 * drive the real ticker with mock timers and assert the isolation promises:
 * one broken workspace, report or store degrades the tick, never the process.
 */
function tick(h, steps = 1) {
  // The timers belong to the harness under test, not to the module: a tick
  // driven through another test's mock would prove nothing about this one.
  for (let index = 0; index < steps; index += 1) h.timers.tick(60 * 1000)
}

/** Start a harness whose ticker runs on mock timers. */
function tickingHarness(t, options = {}) {
  const timers = t.mock.timers
  timers.enable({ apis: ['setInterval'] })
  t.after(() => timers.reset())
  const built = harness(options)
  built.timers = timers
  return built
}

/** A parked copy shaped like the one a settled child leaves behind. */
function parkedFor(h, childId) {
  return h.hub.get(placementOf(h.workspace)).assignmentForChild(childId)
}

/** Every event line the hub has written, oldest first. */
function hubEvents(rootHome) {
  const file = join(rootHome, 'events.jsonl')
  if (!existsSync(file)) return []
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter(Boolean)
    .flatMap(line => {
      try {
        return [JSON.parse(line)]
      } catch {
        return []
      }
    })
}

/** Every event line a workspace's company store has written. */
function storeEvents(storeHome) {
  const file = join(storeHome, 'events.jsonl')
  if (!existsSync(file)) return []
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter(Boolean)
    .flatMap(line => {
      try {
        return [JSON.parse(line)]
      } catch {
        return []
      }
    })
}

test('a completed child reports once, to its parent session, with its report text', async () => {
  const h = harness()
  const parent = 'session-parent-completed'
  const { started } = await spawnChild(h, parent)

  assert.equal(new WorkspaceHub({ root: h.rootHome }).reportsFor(parent).length, 0, 'no report before the child ends')
  settle(h.state, started.childId, 'completed', 'Accomplishments: added /health')

  const reports = new WorkspaceHub({ root: h.rootHome }).reportsFor(parent)
  assert.equal(reports.length, 1)
  assert.equal(reports[0].status, 'COMPLETED')
  assert.equal(reports[0].parentSessionId, parent)
  assert.equal(reports[0].assignmentId.length > 0, true)
  assert.match(reports[0].report, /added \/health/)
  assert.equal(reports[0].workspaceId, placementOf(h.workspace).workspaceId)
})

test('a child that ends in error reports FAILED', async () => {
  const h = harness()
  const parent = 'session-parent-failed'
  const { started } = await spawnChild(h, parent)
  settle(h.state, started.childId, 'error', 'boom: the build broke')
  const [report] = new WorkspaceHub({ root: h.rootHome }).reportsFor(parent)
  assert.equal(report.status, 'FAILED')
  assert.match(report.report, /boom/)
})

test('a child cut off by its token budget reports TIMED_OUT', async () => {
  const h = harness()
  const parent = 'session-parent-timeout'
  const { started } = await spawnChild(h, parent)
  settle(h.state, started.childId, 'max-tokens', 'partial output')
  const [report] = new WorkspaceHub({ root: h.rootHome }).reportsFor(parent)
  assert.equal(report.status, 'TIMED_OUT')
})

test('a cancelled child reports CANCELLED', async () => {
  const h = harness()
  const parent = 'session-parent-cancelled'
  const { started } = await spawnChild(h, parent)
  settle(h.state, started.childId, 'aborted', '')
  const [report] = new WorkspaceHub({ root: h.rootHome }).reportsFor(parent)
  assert.equal(report.status, 'CANCELLED')
})

test('a refusal reports BLOCKED, not FAILED: it needs a CEO decision', async () => {
  const h = harness()
  const parent = 'session-parent-blocked'
  const { started } = await spawnChild(h, parent)
  settle(h.state, started.childId, 'refusal', 'I cannot choose between the two schemas without you.')
  const [report] = new WorkspaceHub({ root: h.rootHome }).reportsFor(parent)
  assert.equal(report.status, 'BLOCKED')
})

test('a child that stamps WAITING_EXTERNAL says so even when the host calls it completed', async () => {
  const h = harness()
  const parent = 'session-parent-waiting'
  const { started } = await spawnChild(h, parent)
  settle(h.state, started.childId, 'completed', 'Paused: DIRECTOR-OUTCOME: WAITING_EXTERNAL for CI.')
  const [report] = new WorkspaceHub({ root: h.rootHome }).reportsFor(parent)
  assert.equal(report.status, 'WAITING_EXTERNAL')
})

test('a child disposed before it reports is CRASHED', async () => {
  const h = harness()
  const parent = 'session-parent-crashed'
  const { started } = await spawnChild(h, parent)
  h.state.handlers.get('agent/disposed')({
    agent: { id: started.childId, session: { id: started.childId }, cwd: h.workspace },
  })
  // The settlement waits one turn of the loop so a racing end event can win.
  await new Promise(resolve => setTimeout(resolve, 400))
  const [report] = new WorkspaceHub({ root: h.rootHome }).reportsFor(parent)
  assert.equal(report.status, 'CRASHED')
  assert.equal(report.assignmentId.length > 0, true)
})

test('a child that stops heartbeating is reported, and only a gone child is WORKER_LOST', async () => {
  const h = harness()
  const parent = 'session-parent-lost'
  const { started } = await spawnChild(h, parent)
  const hub = new WorkspaceHub({ root: h.rootHome })
  const store = hub.get(placementOf(h.workspace))
  const record = store.assignmentForChild(started.childId)
  record.lastHeartbeatAt = new Date(Date.now() - 10 * 60_000).toISOString()
  record.adopted = false
  store.saveAssignments()

  // A host that does not answer must not be read as "gone" — nor as anything
  // else: the record stays active so a real end result can still arrive.
  assert.deepEqual(store.sweepAssignments(), [])
  assert.ok(store.assignmentForChild(started.childId))

  // A host that says the child is gone is believed.
  const opened = store.openAssignment({ childId: 'child-lost', parentSessionId: parent, stage: 'implement' })
  opened.lastHeartbeatAt = new Date(Date.now() - 10 * 60_000).toISOString()
  store.saveAssignments()
  const [lost] = store.sweepAssignments(() => false)
  assert.equal(lost.status, 'WORKER_LOST')
  hub.deliverReport({ ...lost, text: 'lost' })
  const [report] = hub.reportsFor(parent)
  assert.equal(report.status, 'WORKER_LOST')
})

test('a child the host still lists but that went quiet is UNRESPONSIVE', async () => {
  const h = harness()
  const parent = 'session-parent-unresponsive'
  const { started } = await spawnChild(h, parent)
  const hub = new WorkspaceHub({ root: h.rootHome })
  const store = hub.get(placementOf(h.workspace))
  const record = store.assignmentForChild(started.childId)
  record.lastHeartbeatAt = new Date(Date.now() - 10 * 60_000).toISOString()
  record.adopted = false
  store.saveAssignments()

  const [quiet] = store.sweepAssignments(() => true)
  assert.equal(quiet.status, 'UNRESPONSIVE')
})

test('a second lifecycle event for the same child does not produce a second report', async () => {
  const h = harness()
  const parent = 'session-parent-duplicate'
  const { started } = await spawnChild(h, parent)
  settle(h.state, started.childId, 'completed', 'done')
  settle(h.state, started.childId, 'completed', 'done again')
  h.state.handlers.get('agent/disposed')({ agent: { id: started.childId, session: { id: started.childId }, cwd: h.workspace } })

  const hub = new WorkspaceHub({ root: h.rootHome })
  assert.equal(hub.reportsFor(parent).length, 1)
  const store = hub.get(placementOf(h.workspace))
  assert.equal(store.assignments.history.filter(item => item.assignmentId).length, 1)
  assert.equal(store.assignmentForChild(started.childId), null)
})

test('a parent that cannot be placed parks the report instead of dropping it', async () => {
  const h = harness()
  const parent = 'session-parent-gone'
  const { started } = await spawnChild(h, parent)
  // The session record is the only place a parent can be resolved from; remove
  // it while the child is still running, the way a deleted workspace looks.
  unlinkSync(join(h.home, 'sessions', `${parent}.json`))
  settle(h.state, started.childId, 'completed', 'report with nowhere to go')

  const hub = new WorkspaceHub({ root: h.rootHome })
  assert.equal(hub.reportsFor(parent).length, 0)
  const parked = hub.parkedReports()
  assert.equal(parked.length, 1)
  assert.equal(parked[0].status, 'COMPLETED')
  assert.equal(parked[0].parentSessionId, parent)
  assert.ok(parked[0].reason, 'the parked report says why it could not be placed')
})

test('a restart re-opens the same home, still knows the assignment and never duplicates its report', async () => {
  const h = harness()
  const parent = 'session-parent-restart'
  const { started } = await spawnChild(h, parent)

  const reopened = new WorkspaceHub({ root: h.rootHome })
  const store = reopened.get(placementOf(h.workspace))
  const known = store.assignmentForChild(started.childId)
  assert.ok(known, 'the assignment survives a restart')
  assert.equal(known.parentSessionId, parent)
  assert.equal(known.status, 'running')

  settle(h.state, started.childId, 'completed', 'done before restart')
  assert.equal(reopened.reportsFor(parent).length, 1)

  // A fresh hub over the same home sees a settled assignment, not a runnable one,
  // and cannot mint a second report for it.
  const restarted = new WorkspaceHub({ root: h.rootHome })
  const after = restarted.get(placementOf(h.workspace))
  assert.equal(after.assignmentForChild(started.childId), null)
  assert.equal(after.settleAssignment(started.childId, { status: 'FAILED' }), null)
  assert.equal(restarted.reportsFor(parent).length, 1)
  assert.equal(after.assignments.history.length, 1)
})

test('a ticker-only API is called on the hub, never on a scoped company', async t => {
  const h = tickingHarness(t)
  assert.equal(typeof h.hub?.parkedReports, 'function')
  // The defect this pins: `parkedReports` lives on the hub, so a scoped company
  // that answers for tasks, workers and cards must not be asked for it.
  for (const scoped of h.hub.list()) {
    assert.equal(scoped.parkedReports, undefined, 'a company must not expose a hub API')
    assert.equal(scoped.dropParkedReport, undefined, 'a company must not expose a hub API')
  }
  await spawnChild(h, 'session-tick-hub-api')
  assert.doesNotThrow(() => tick(h, 1))
})

test('one throwing workspace does not stop the others from being renewed', async t => {
  const h = tickingHarness(t)
  await spawnChild(h, 'session-tick-isolation')
  const scoped = h.hub.list()[0]
  const seen = []
  const original = scoped.releaseClosedWorkers
  scoped.releaseClosedWorkers = function broken() {
    seen.push(this.workspace.id)
    throw new Error('the store for this workspace is unreadable')
  }
  try {
    assert.doesNotThrow(() => tick(h, 1), 'the tick itself must survive a broken workspace')
  } finally {
    scoped.releaseClosedWorkers = original
  }
  assert.equal(seen.length, 1, 'the broken workspace was still visited exactly once')
  const failures = storeEvents(h.home).filter(event => event.type === 'tick/workspace-failed')
  assert.equal(failures.length, 1, 'the failure is recorded against the workspace that broke')
  assert.match(failures[0].data.error, /unreadable/)
})

test('a workspace whose store cannot log still leaves a record on the hub', async t => {
  const h = tickingHarness(t)
  await spawnChild(h, 'session-tick-deaf-store')
  const scoped = h.hub.list()[0]
  const failWorkers = scoped.releaseClosedWorkers
  const failLog = scoped.logEvent
  scoped.releaseClosedWorkers = function broken() {
    throw new Error('the store for this workspace is unreadable')
  }
  // The store that failed is the one expected to record the failure, so it
  // cannot: the line has to land somewhere rather than vanish with it.
  scoped.logEvent = function alsoBroken() {
    throw new Error('the store for this workspace is unreadable')
  }
  try {
    assert.doesNotThrow(() => tick(h, 1), 'the tick survives a workspace that cannot even log')
  } finally {
    scoped.releaseClosedWorkers = failWorkers
    scoped.logEvent = failLog
  }
  const failures = hubEvents(h.rootHome).filter(event => event.type === 'tick/workspace-failed')
  assert.equal(failures.length, 1, 'the hub keeps the record the broken store could not')
  assert.match(failures[0].data.error, /unreadable/)
})

test('a report that throws while delivering stays parked and does not stop the next one', async t => {
  const h = tickingHarness(t)
  const parent = 'session-tick-throwing'
  const { started } = await spawnChild(h, parent)
  const hub = h.hub
  // Both copies resolve to this parent's workspace, so delivery is attempted.
  // Each carries its own assignment id: a parked file is keyed by it, so two
  // copies sharing one id would be one copy.
  const parked = ({ id, text }) => ({ ...parkedFor(h, started.childId), assignmentId: id, text })
  const broken = parked({ id: 'a-tick-throws', text: 'one' })
  const fine = parked({ id: 'b-tick-fine', text: 'two' })
  hub.parkReport(broken)
  hub.parkReport(fine)
  assert.equal(hub.parkedReports().length, 2)

  const attempts = []
  hub.deliverReport = function failing(report) {
    attempts.push(report.assignmentId)
    if (report.assignmentId === broken.assignmentId) throw new Error('the report writer is unavailable')
    return { ok: true, parked: false }
  }
  assert.doesNotThrow(() => tick(h, 1))

  // The failing copy is reported, the next copy is still delivered, and the
  // throw never reached the interval.
  const failures = storeEvents(h.home).filter(event => event.type === 'report/retry-failed')
  assert.equal(failures.length, 1)
  assert.match(failures[0].data.error, /unavailable/)
  assert.deepEqual(attempts.sort(), [broken.assignmentId, fine.assignmentId].sort(), 'every copy is attempted')
  assert.deepEqual(hub.parkedReports().map(report => report.assignmentId), [broken.assignmentId], 'only the broken copy stays')
})

test('a failed delivery leaves the parked copy in place so the next tick retries it', async t => {
  const h = tickingHarness(t)
  const parent = 'session-tick-retry'
  const { started } = await spawnChild(h, parent)
  const hub = h.hub
  const sessionFile = join(h.home, 'sessions', `${parent}.json`)
  const saved = readFileSync(sessionFile, 'utf8')
  unlinkSync(sessionFile)
  settle(h.state, started.childId, 'completed', 'report that cannot be placed yet')
  const [parked] = hub.parkedReports()
  assert.ok(parked, 'the report is parked while the parent is unplaceable')

  // With the parent placeable again, a refusal and a throwing retry both
  // exercise the same rule: the copy survives.
  // The fixture wrote this file a few assertions ago; reading it back is the
  // restore step, so a throw here means the fixture is broken, not the tick.
  writeJson(sessionFile, JSON.parse(saved))
  const misplaced = hub.parkedReports()[0]
  hub.deliverReport = function refusing() {
    hub.parkReport({ ...misplaced, reason: 'workspace-mismatch' })
    return { ok: false, placed: false, parked: true, reason: 'workspace-mismatch' }
  }
  assert.doesNotThrow(() => tick(h, 1))
  assert.equal(hub.parkedReports().length, 1, 'a refused delivery keeps its durable copy')
  let failures = storeEvents(h.home).filter(event => event.type === 'report/retry-failed')
  assert.equal(failures.length, 0, 'a refusal is a decision, not a failed attempt')

  hub.deliverReport = () => { throw new Error('the report writer is unavailable') }
  assert.doesNotThrow(() => tick(h, 1))
  assert.equal(hub.parkedReports().length, 1, 'a throwing delivery keeps its durable copy')
  // The retry runs inside the parent's workspace, so it is recorded there.
  failures = storeEvents(h.home).filter(event => event.type === 'report/retry-failed')
  assert.equal(failures.length, 1, 'the throwing delivery is recorded')
  assert.match(failures[0].data.error, /unavailable/)
})

test('a successful delivery removes the parked copy on the same tick', async t => {
  const h = tickingHarness(t)
  const parent = 'session-tick-drop'
  const { started } = await spawnChild(h, parent)
  const hub = h.hub
  const sessionFile = join(h.home, 'sessions', `${parent}.json`)
  const saved = readFileSync(sessionFile, 'utf8')
  unlinkSync(sessionFile)
  settle(h.state, started.childId, 'completed', 'report waiting for its parent')
  assert.equal(hub.parkedReports().length, 1)

  // The parent comes back, so the next tick can place and deliver the report.
  writeJson(sessionFile, JSON.parse(saved))
  assert.doesNotThrow(() => tick(h, 1))
  assert.equal(hub.parkedReports().length, 0, 'a delivered report leaves no parked copy behind')
  assert.equal(hub.reportsFor(parent).length, 1, 'the report reached its parent session')
})

test('an unplaceable report is named once, not once per tick', async t => {
  const h = tickingHarness(t)
  const hub = h.hub
  hub.parkReport({ assignmentId: 'a-lost', parentSessionId: 'session-nowhere', status: 'COMPLETED', text: 'lost' })
  assert.doesNotThrow(() => tick(h, 3))
  const named = hubEvents(h.rootHome).filter(event => event.type === 'report/unplaceable')
  assert.equal(named.length, 1, 'three ticks name the same report once')
  assert.equal(hub.parkedReports().length, 1, 'naming a report never discards it')
})

test('many parked reports for one parent are all delivered by one tick', async t => {
  const h = tickingHarness(t)
  const parent = 'session-tick-batch'
  const { started } = await spawnChild(h, parent)
  const hub = h.hub
  settle(h.state, started.childId, 'completed', 'the first report')
  const [first] = hub.reportsFor(parent)
  assert.ok(first)

  const store = hub.get(placementOf(h.workspace))
  const batched = []
  for (let index = 0; index < 4; index += 1) {
    const record = store.openAssignment({ childId: `child-batch-${index}`, parentSessionId: parent, stage: 'implement' })
    hub.parkReport({ ...record, status: 'COMPLETED', text: `batched ${index}`, reason: 'forced' })
    batched.push(record.assignmentId)
  }
  assert.equal(hub.parkedReports().length, 4)

  // One retry that throws must not take the reports queued behind it with it.
  let attempts = 0
  let delayed = null
  const deliver = hub.deliverReport
  hub.deliverReport = function flaky(report) {
    attempts += 1
    if (attempts === 2) {
      delayed = report.assignmentId
      throw new Error('the report writer is unavailable')
    }
    return deliver.call(this, report)
  }
  try {
    assert.doesNotThrow(() => tick(h, 1))
  } finally {
    hub.deliverReport = deliver
  }
  assert.equal(attempts, 4, 'every queued report was attempted after the throw')
  // The retry path rewrites the parked copy it carries, so assert on identity
  // rather than on the record it happened to start from: a copy that lost the
  // report's own assignment id could never be delivered afterwards.
  const [kept] = hub.parkedReports()
  assert.equal(kept.assignmentId, delayed, 'only the report whose delivery threw is kept')
  const deliveredIds = hubEvents(h.rootHome)
    .filter(event => event.type === 'report/delivered')
    .map(event => event.data.assignmentId)
    .filter(assignmentId => batched.includes(assignmentId))
  assert.equal(deliveredIds.length, 3, 'the three reports around the throwing one still reached the parent')
  for (const assignmentId of deliveredIds) assert.ok(batched.includes(assignmentId))
})

test('a parked store that cannot be read does not end the tick with a throw', async t => {
  const h = tickingHarness(t)
  await spawnChild(h, 'session-tick-unreadable')
  const hub = h.hub
  const original = hub.parkedReports
  hub.parkedReports = () => { throw new Error('the parked directory is unreadable') }
  try {
    assert.doesNotThrow(() => tick(h, 1), 'an unreadable parked store is a logged gap, not a crash')
  } finally {
    hub.parkedReports = original
  }
  const logged = hubEvents(h.rootHome).filter(event => event.type === 'tick/parked-unreadable')
  assert.equal(logged.length, 1, 'the unreadable store is named')
  assert.match(logged[0].data.error, /unreadable/)
})

test('a lookup that throws names its report once and keeps the copy', async t => {
  const h = tickingHarness(t)
  const hub = h.hub
  // Resolution itself can fail — a workspace directory that cannot be read. The
  // loop must survive that, and the report it could not place must be named
  // exactly like a parent the hub does not know, not retried in silence.
  hub.parkReport({ assignmentId: 'a-unresolvable', parentSessionId: 'session-throws', status: 'COMPLETED', text: 'one' })
  hub.parkReport({ assignmentId: 'b-unknown', parentSessionId: 'session-unknown', status: 'COMPLETED', text: 'two' })
  const find = hub.findBySession
  hub.findBySession = function exploding(sessionId) {
    if (sessionId === 'session-throws') throw new Error('the workspace directory is unreadable')
    return find.call(this, sessionId)
  }

  assert.doesNotThrow(() => tick(h, 1))
  const named = hubEvents(h.rootHome).filter(event => event.type === 'report/unplaceable')
  assert.equal(named.length, 2, 'both reports are named rather than left silent')
  const thrown = named.find(event => event.data.assignmentId === 'a-unresolvable')
  assert.match(thrown.data.reason, /unreadable/, 'the reason carries why the lookup failed')
  const known = named.find(event => event.data.assignmentId === 'b-unknown')
  assert.match(known.data.reason, /knows no workspace/, 'a plain miss keeps its own wording')
  assert.equal(hub.parkedReports().length, 2, 'both copies stay until a tick can deliver them')

  // Naming is a one-time event per assignment, including for the throwing path.
  assert.doesNotThrow(() => tick(h, 2))
  assert.equal(
    hubEvents(h.rootHome).filter(event => event.type === 'report/unplaceable').length,
    2,
    'a later tick does not name them again',
  )
})

test('a settled record whose delivery throws is kept as a copy', async t => {
  const h = tickingHarness(t)
  const { hub } = h
  const parent = 'session-tick-swept'
  await spawnChild(h, parent)
  const store = hub.get(placementOf(h.workspace))
  const opened = store.openAssignment({
    childId: 'child-tick-swept',
    parentSessionId: parent,
    stage: 'implement',
  })
  // A sweep only settles a record the host calls gone, and this harness has no
  // host list: the settled record a sweep would return is the input here.
  const settled = store.settleAssignment({ assignmentId: opened.assignmentId }, { status: 'WORKER_LOST' })
  store.sweepAssignments = () => [settled]
  const writer = hub.deliverReport
  hub.deliverReport = () => {
    throw new Error('the report writer is unavailable')
  }

  assert.doesNotThrow(() => tick(h, 1))
  assert.equal(
    storeEvents(h.home).filter(event => event.type === 'assignment/delivery-failed').length,
    1,
    'the failed delivery is named',
  )
  assert.equal(hub.parkedReports().length, 1, 'the report survives the failed write')
  assert.equal(hub.parkedReports()[0].assignmentId, opened.assignmentId, 'the copy is the settled record')

  hub.deliverReport = writer
  tick(h, 1)
  assert.equal(hub.parkedReports().length, 0, 'the retry delivers it once the writer is back')

  // A report that cannot be written and cannot be kept is the one case that
  // must leave a line: nothing else would say the outcome was lost.
  const second = store.openAssignment({ childId: 'child-tick-swept-2', parentSessionId: parent, stage: 'implement' })
  const settledAgain = store.settleAssignment({ assignmentId: second.assignmentId }, { status: 'WORKER_LOST' })
  store.sweepAssignments = () => [settledAgain]
  hub.deliverReport = () => {
    throw new Error('the report writer is unavailable')
  }
  hub.parkReport = () => {
    throw new Error('the parked directory is read-only')
  }
  assert.doesNotThrow(() => tick(h, 1))
  assert.equal(
    storeEvents(h.home).filter(event => event.type === 'assignment/repark-failed').length,
    1,
    'a report that cannot be kept is named',
  )
  // A record whose outcome went nowhere is the one the CEO must be able to see.
  const lost = store.assignments.history.at(-1)
  assert.equal(lost.deliveredAt, null, 'the ledger does not claim delivery')
  assert.equal(lost.status, 'WORKER_LOST', 'the outcome is recorded even though the report was lost')
})

test('a tick still running is skipped, and the guard belongs to its own run', async t => {
  const h = tickingHarness(t)
  await spawnChild(h, 'session-tick-overlap')
  const store = h.hub.get(placementOf(h.workspace))
  let reentered = 0
  let nestedSkipped = []
  const original = store.reconcileWorkers
  store.reconcileWorkers = function reentrant() {
    if (!reentered) {
      reentered += 1
      tick(h, 1)
      nestedSkipped = hubEvents(h.rootHome).filter(event => event.type === 'tick/skipped')
    }
    return original.call(this)
  }
  assert.doesNotThrow(() => tick(h, 1))
  assert.equal(reentered, 1, 'the overlapping fire really did run')
  // Every overlapping fire must log instead of running a body. The mock timer
  // can deliver the same due window more than once while the body is paused, so
  // the count is compared with the nested one: nothing may be added by the outer
  // fire, which is what "exactly the overlapping fires were skipped" means.
  assert.ok(nestedSkipped.length >= 1, 'the overlapping fire is skipped, not stacked')
  const outer = hubEvents(h.rootHome).filter(event => event.type === 'tick/skipped')
  assert.equal(outer.length, nestedSkipped.length, 'no further fire was skipped after the body returned')
  for (const event of outer) assert.match(event.data.reason, /still running/)
  // The run that owned the guard cleared it on its way out: the next interval
  // starts a fresh body rather than skipping for the life of the process.
  const before = outer.length
  assert.doesNotThrow(() => tick(h, 1))
  assert.equal(hubEvents(h.rootHome).filter(event => event.type === 'tick/skipped').length, before)
  assert.equal(reentered, 1, 'the later tick ran its own body rather than skipping')
})

test('an unexpected ticker error is caught and logged instead of killing the host', async t => {
  const h = tickingHarness(t)
  await spawnChild(h, 'session-tick-crash')
  const scoped = h.hub.list()[0]
  const hub = h.hub
  const original = scoped.reconcileWorkers
  scoped.reconcileWorkers = () => { throw new Error('reconcile exploded') }
  const originalList = hub.list
  hub.list = function throwingList() {
    throw new Error('the workspace directory vanished mid-tick')
  }
  try {
    assert.doesNotThrow(() => tick(h, 1), 'a throw this far up would be an uncaughtException')
  } finally {
    hub.list = originalList
    scoped.reconcileWorkers = original
  }
  const failed = hubEvents(h.rootHome).filter(event => event.type === 'tick/failed')
  assert.equal(failed.length, 1)
  assert.match(failed[0].data.error, /vanished mid-tick/)
})

test('a refusal that parks nothing keeps the copy for the next tick', async t => {
  const h = tickingHarness(t)
  const { hub } = h
  const parent = 'session-tick-bare-refusal'
  const { started } = await spawnChild(h, parent)
  const store = hub.get(placementOf(h.workspace))
  const record = store.openAssignment({ childId: started.childId, parentSessionId: parent, stage: 'implement' })
  hub.parkReport({ ...record, status: 'COMPLETED', text: 'refused without re-parking' })

  let attempts = 0
  hub.deliverReport = () => {
    attempts += 1
    return { ok: false, placed: false, parked: false, reason: 'invalid-report' }
  }

  assert.doesNotThrow(() => tick(h, 2))
  assert.equal(attempts, 2, 'the tick keeps trying a copy it could not place')
  assert.equal(hub.parkedReports().length, 1, 'the copy is still there for the tick after that')
})

test('a delivered copy whose file cannot be read is not delivered again', async t => {
  const h = tickingHarness(t)
  const parent = 'session-tick-unreadable-marker'
  const { started } = await spawnChild(h, parent)
  const hub = h.hub
  const store = hub.get(placementOf(h.workspace))
  const record = store.openAssignment({ childId: started.childId, parentSessionId: parent, stage: 'implement' })
  hub.parkReport({ ...record, status: 'COMPLETED', text: 'delivered once' })
  const file = join(h.rootHome, 'reports', 'parked', `${record.assignmentId}.json`)

  const deliver = hub.deliverReport
  let attempts = 0
  hub.deliverReport = function counted(report) {
    attempts += 1
    return deliver.call(this, report)
  }
  // Neither the unlink nor the marker lands, so the delivery has to be held in
  // memory: this is the only state that reaches the ledger reconcile.
  hub.dropParkedReport = () => { throw new Error('the parked directory is read-only') }
  const mark = hub.markParkedReportDelivered
  hub.markParkedReportDelivered = () => { throw new Error('the parked file cannot be rewritten') }
  hub.purgeDeliveredParkedReports = () => 0
  assert.doesNotThrow(() => tick(h, 1))
  assert.equal(attempts, 1)
  assert.equal(hub.deliveredParkedReports().length, 0, 'the file never got the mark')

  // The copy becomes unreadable: the list readers skip it, so the ledger is the
  // only thing that still knows the parent has this report.
  writeFileSync(file, '{ not json')
  hub.markParkedReportDelivered = mark
  assert.doesNotThrow(() => tick(h, 2))
  assert.equal(attempts, 1, 'a copy the lists cannot see is not handed over again')

  // It becomes readable again with no delivered mark — an interrupted write
  // finished, or an operator restored the file. Only the kept id stands between
  // it and a second delivery.
  writeFileSync(file, JSON.stringify({ ...record, status: 'COMPLETED', text: 'delivered once' }))
  assert.equal(hub.parkedReports().length, 1, 'the copy is back in the retry queue')
  assert.doesNotThrow(() => tick(h, 3))
  assert.equal(attempts, 1, 'the parent is not handed the report twice')
})

test('disposing the plugin clears the ticker so no further tick runs', async t => {
  const h = tickingHarness(t)
  await spawnChild(h, 'session-tick-dispose')
  assert.doesNotThrow(() => tick(h, 1), 'the ticker runs while the plugin is mounted')

  const dispose = h.state.handlers.get('dispose')
  assert.equal(typeof dispose, 'function', 'the plugin registers a dispose handler')
  dispose()
  const before = hubEvents(h.rootHome).length
  assert.doesNotThrow(() => tick(h, 2), 'a fired timer after dispose does nothing')
  assert.equal(hubEvents(h.rootHome).length, before, 'no tick ran after dispose')
})

test('a copy that cannot be unlinked is not delivered a second time', async t => {
  const h = tickingHarness(t)
  const parent = 'session-tick-undroppable'
  const { started } = await spawnChild(h, parent)
  const hub = h.hub
  const store = hub.get(placementOf(h.workspace))
  const record = store.openAssignment({ childId: started.childId, parentSessionId: parent, stage: 'implement' })
  hub.parkReport({ ...record, status: 'COMPLETED', text: 'delivered once' })

  // The hub writes the report file once and answers `duplicate` afterwards, so
  // the file cannot show a second attempt: count the attempts themselves.
  const deliver = hub.deliverReport
  let attempts = 0
  hub.deliverReport = function counted(report) {
    attempts += 1
    return deliver.call(this, report)
  }
  // Both removals fail, so the file really does outlive its delivery.
  hub.dropParkedReport = () => { throw new Error('the parked directory is read-only') }
  const purge = hub.purgeDeliveredParkedReports
  hub.purgeDeliveredParkedReports = () => { throw new Error('the parked directory is read-only') }

  assert.doesNotThrow(() => tick(h, 1))
  assert.equal(attempts, 1, 'the parent receives the report once')
  // The failed unlink is named once for the delivery. The copy took its mark and
  // the next step clears it, so the store must not say it again.
  assert.equal(
    storeEvents(h.home).filter(event => event.type === 'report/undroppable').length,
    1,
    'the failed unlink is named once for the delivery it belongs to',
  )

  // The copy is still on disk but marked delivered, so it leaves the retry
  // queue — not for the next tick, and not for the one after that.
  assert.equal(hub.deliveredParkedReports().length, 1, 'the delivered copy is still on disk')
  assert.equal(hub.parkedReports().length, 0, 'but it leaves the retry queue')
  assert.doesNotThrow(() => tick(h, 3))
  assert.equal(attempts, 1, 'a delivered report is never delivered a second time')

  // The mark lives in the file, so a restart that loses every in-memory set
  // still refuses to hand the same report over again.
  const restarted = new (hub.constructor)({ root: h.rootHome })
  assert.equal(restarted.parkedReports().length, 0, 'a fresh hub also leaves it alone')
  let afterRestart = 0
  const freshDeliver = restarted.deliverReport
  restarted.deliverReport = function counted(report) {
    afterRestart += 1
    return freshDeliver.call(this, report)
  }
  hub.parkedReports = () => restarted.parkedReports()
  hub.deliverReport = restarted.deliverReport
  assert.doesNotThrow(() => tick(h, 1))
  assert.equal(afterRestart, 0, 'the restart still knows the parent already has it')

  // A copy that could not be removed is cleared as soon as the directory lets
  // it go, so it does not pile up for the life of the store.
  hub.purgeDeliveredParkedReports = purge
  hub.parkedReports = restarted.parkedReports.bind(restarted)
  assert.doesNotThrow(() => tick(h, 1))
  assert.equal(restarted.deliveredParkedReports().length, 0, 'the leftover file is cleared')
  assert.equal(afterRestart, 0, 'and clearing it delivered nothing')
})

test('a mark that quietly answers no is treated like one that throws', async t => {
  const h = tickingHarness(t)
  const { hub } = h
  const parent = 'session-tick-quiet-mark'
  const { started } = await spawnChild(h, parent)
  const store = hub.get(placementOf(h.workspace))
  const record = store.openAssignment({ childId: started.childId, parentSessionId: parent, stage: 'implement' })
  hub.parkReport({ ...record, status: 'COMPLETED', text: 'delivered but unmarkable' })

  let attempts = 0
  const deliver = hub.deliverReport.bind(hub)
  hub.deliverReport = report => {
    attempts += 1
    return deliver(report)
  }
  hub.dropParkedReport = () => { throw new Error('the parked directory is read-only') }
  // A mark that returns false without throwing is the same fact as one that
  // throws: the file cannot say the parent has the report.
  hub.markParkedReportDelivered = () => false

  assert.doesNotThrow(() => tick(h, 1))
  assert.equal(attempts, 1, 'the parent receives the report once')
  const marker = storeEvents(h.home).filter(event => event.type === 'report/undeliverable-marker')
  assert.equal(marker.length, 1, 'the unmarkable copy is named')
  assert.match(marker[0].data.markingError, /could not be marked/)

  assert.doesNotThrow(() => tick(h, 3))
  assert.equal(attempts, 1, 'this process still refuses to hand it over twice')
  assert.equal(storeEvents(h.home).filter(event => event.type === 'report/undeliverable-marker').length, 1)
})

test('a copy that cannot even be marked is still not delivered twice', async t => {
  const h = tickingHarness(t)
  const parent = 'session-tick-unmarkable'
  const { started } = await spawnChild(h, parent)
  const hub = h.hub
  const store = hub.get(placementOf(h.workspace))
  const record = store.openAssignment({ childId: started.childId, parentSessionId: parent, stage: 'implement' })
  hub.parkReport({ ...record, status: 'COMPLETED', text: 'delivered but unmarkable' })

  const deliver = hub.deliverReport
  let attempts = 0
  hub.deliverReport = function counted(report) {
    attempts += 1
    return deliver.call(this, report)
  }
  // Neither removal nor marking works: the file cannot say the parent has it.
  const drop = hub.dropParkedReport
  const mark = hub.markParkedReportDelivered
  hub.dropParkedReport = () => { throw new Error('the parked directory is read-only') }
  hub.markParkedReportDelivered = () => { throw new Error('the parked file cannot be rewritten') }

  assert.doesNotThrow(() => tick(h, 1))
  assert.equal(attempts, 1, 'the parent receives the report once')
  const marker = storeEvents(h.home).filter(event => event.type === 'report/undeliverable-marker')
  assert.equal(marker.length, 1, 'the unmarkable copy is named')
  assert.match(marker[0].data.markingError, /cannot be rewritten/)

  // The file still looks queued, so memory has to carry the fact.
  assert.doesNotThrow(() => tick(h, 3))
  assert.equal(attempts, 1, 'this process still refuses to hand it over twice')

  // Once marking works again the durable form takes over.
  hub.dropParkedReport = drop
  hub.markParkedReportDelivered = mark
  assert.doesNotThrow(() => tick(h, 1))
  assert.equal(attempts, 1, 'and the durable mark takes over')
  assert.equal(hub.parkedReports().length, 0, 'the queue is empty once the mark lands')

  // The remembered copy must also be settled while the queue itself cannot be
  // read: its file is still there, and a restart during the outage would hand
  // the parent the report a second time.
  const second = hub.get(placementOf(h.workspace))
  const other = second.openAssignment({ childId: started.childId, parentSessionId: parent, stage: 'implement' })
  hub.parkReport({ ...other, status: 'COMPLETED', text: 'held through an outage' })
  hub.dropParkedReport = () => { throw new Error('the parked directory is read-only') }
  hub.markParkedReportDelivered = () => { throw new Error('the parked file cannot be rewritten') }
  const before = attempts
  assert.doesNotThrow(() => tick(h, 1))
  assert.equal(attempts - before, 1, 'the second copy is delivered once')

  // Marking works again, but the queue cannot be listed this tick.
  hub.dropParkedReport = drop
  hub.markParkedReportDelivered = mark
  const listParked = hub.parkedReports
  hub.parkedReports = () => { throw new Error('the parked directory is unreadable') }
  assert.doesNotThrow(() => tick(h, 1))
  hub.parkedReports = listParked
  assert.equal(
    hub.parkedReports().length,
    0,
    'the held copy was settled during the outage, so a restart cannot duplicate it',
  )
  assert.equal(hub.deliveredParkedReports().length, 0, 'nothing is left waiting for a purge')
})

test('a drop that succeeds is not recorded as a failure', async t => {
  const h = tickingHarness(t)
  const parent = 'session-tick-clean-drop'
  const { started } = await spawnChild(h, parent)
  const hub = h.hub
  const store = hub.get(placementOf(h.workspace))
  const record = store.openAssignment({ childId: started.childId, parentSessionId: parent, stage: 'implement' })
  hub.parkReport({ ...record, status: 'COMPLETED', text: 'delivered cleanly' })

  assert.doesNotThrow(() => tick(h, 1))
  assert.equal(hub.parkedReports().length, 0, 'the copy is gone')
  const undroppable = [...storeEvents(h.home), ...hubEvents(h.rootHome)].filter(event => event.type === 'report/undroppable')
  // The flag that keeps a failed copy from being re-delivered must stay clean on
  // the ordinary path; only a throwing drop may set it.
  assert.equal(undroppable.length, 0, 'nothing failed, so nothing is remembered as undroppable')
})
