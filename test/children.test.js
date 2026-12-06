/**
 * Issue #84: every child reports its outcome to the session that spawned it.
 * These tests drive the real plugin through host lifecycle events and assert
 * the durable report the CEO keeps: one per assignment, addressed to the
 * originating session, distinct per ending, and durable across a restart.
 */
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { hostname, tmpdir } from 'node:os'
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
  apply(ctx, { home, ...options })
  const storeHome = join(canonicalRoot(home), 'workspaces', workspaceId(canonicalRoot(workspace)))
  return { ctx, state, home: storeHome, rootHome: home, workspace }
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

test('a report parked before there was a store is adopted, not orphaned', () => {
  const rootHome = mkdtempSync(join(tmpdir(), 'director-adopt-'))
  try {
    const hub = new WorkspaceHub({ root: rootHome })
    mkdirSync(join(rootHome, 'undelivered'), { recursive: true })
    const legacy = join(rootHome, 'undelivered', 'events.jsonl')
    writeFileSync(legacy, [
      JSON.stringify({ event: 'child/report', payload: { assignmentId: 'assign_old', parentSessionId: 'sess-old', status: 'COMPLETED' } }),
      JSON.stringify({ event: 'board/event', payload: { whatever: true } }),
    ].join('\n') + '\n', 'utf8')
    // Adoption is a startup step, not a side effect of listing the store.
    assert.equal(hub.adoptLegacyParkedReports().adopted, 1, 'the old line was adopted once')
    const reports = hub.parkedReports()
    assert.equal(reports.length, 1, 'the old child report reached the store')
    assert.equal(reports[0].assignmentId, 'assign_old')
    let stored = null
    try {
      stored = JSON.parse(readFileSync(join(rootHome, 'reports', 'parked', 'assign_old.json'), 'utf8'))
    } catch (error) {
      assert.fail(`the adopted report is unreadable: ${error.message}`)
    }
    assert.equal(stored.status, 'COMPLETED', 'the adopted report kept what the event carried')
    assert.equal(hub.parkedReports().length, 1, 'a second read adopts nothing new')
    const left = readFileSync(legacy, 'utf8')
    assert.match(left, /board\/event/, 'the unrelated event is still parked')
    assert.doesNotMatch(left, /child\/report/, 'an adopted event cannot be replayed twice')
    // A second process opening the same store must not adopt the same line
    // again, and a legacy line that disagrees with the copy on disk is a second
    // outcome rather than a duplicate of the first.
    writeFileSync(legacy, [
      JSON.stringify({ event: 'child/report', payload: { assignmentId: 'assign_old', parentSessionId: 'sess-old', status: 'FAILED' } }),
    ].join('\n') + '\n', 'utf8')
    const reopened = new WorkspaceHub({ root: rootHome })
    reopened.adoptLegacyParkedReports()
    assert.equal(reopened.parkedReports().length, 1, 'the same root still holds exactly one report')
    assert.match(readFileSync(legacy, 'utf8'), /assign_old/, 'a disagreeing line is kept, never dropped')
    // One copy, and it is the outcome that was actually delivered: a second
    // outcome for the same assignment must not overwrite the first silently.
    const kept = readdirSync(join(rootHome, 'reports', 'parked')).filter(name => name.startsWith('assign_old'))
    assert.deepEqual(kept, ['assign_old.json'], 'the disagreeing line did not become a second copy')
    let keptCopy = null
    try {
      keptCopy = JSON.parse(readFileSync(join(rootHome, 'reports', 'parked', 'assign_old.json'), 'utf8'))
    } catch (error) {
      assert.fail(`the kept report is unreadable: ${error.message}`)
    }
    assert.equal(keptCopy.status, 'COMPLETED')
    // The kept line stays kept: adoption neither drops it nor rewrites the file
    // again on the next start.
    assert.equal(reopened.adoptLegacyParkedReports().adopted, 0, 'the disagreeing line is not adopted on the first read')
    // A kept line is not silent: the operator is told once per start that the
    // store would not take it, which is the difference between kept and ignored.
    assert.match(readFileSync(join(rootHome, 'events.jsonl'), 'utf8'), /report\/adopt-refused/, 'the kept line is reported')
    assert.match(readFileSync(legacy, 'utf8'), /"status":"FAILED"/, 'the kept line survives a third adoption')
  } finally {
    rmSync(rootHome, { recursive: true, force: true })
  }
})

test('a line a busy writer put beside the file is folded in, then removed', () => {
  const rootHome = mkdtempSync(join(tmpdir(), 'director-side-'))
  try {
    const hub = new WorkspaceHub({ root: rootHome })
    mkdirSync(join(rootHome, 'undelivered'), { recursive: true })
    writeFileSync(join(rootHome, 'undelivered', 'events.jsonl'), '', 'utf8')
    // A writer that could not take the lease writes beside the file instead of
    // into the window a migration is about to replace.
    const side = join(rootHome, 'undelivered', 'events.99999.jsonl')
    writeFileSync(side, JSON.stringify({
      event: 'child/report',
      payload: { assignmentId: 'assign_side', parentSessionId: 'sess-side', status: 'FAILED' },
    }) + '\n', 'utf8')
    assert.equal(hub.adoptLegacyParkedReports().adopted, 1, 'the side line was adopted')
    assert.equal(existsSync(side), false, 'the side file is gone once its line is in the store')
    let stored = null
    try {
      stored = JSON.parse(readFileSync(join(rootHome, 'reports', 'parked', 'assign_side.json'), 'utf8'))
    } catch (error) {
      assert.fail(`the adopted side report is unreadable: ${error.message}`)
    }
    assert.equal(stored.status, 'FAILED')
  } finally {
    rmSync(rootHome, { recursive: true, force: true })
  }
})

test('a second outcome in a side file is carried into the main file, not destroyed', () => {
  const rootHome = mkdtempSync(join(tmpdir(), 'director-side-refused-'))
  try {
    const hub = new WorkspaceHub({ root: rootHome })
    mkdirSync(join(rootHome, 'undelivered'), { recursive: true })
    writeFileSync(join(rootHome, 'undelivered', 'events.jsonl'), '', 'utf8')
    // A copy this assignment already holds, worded differently: the store refuses
    // to replace an outcome the parent may already have read.
    hub.parkReport({ assignmentId: 'assign_twice', parentSessionId: 'sess-twice', status: 'COMPLETED' })
    const side = join(rootHome, 'undelivered', 'events.4242.jsonl')
    writeFileSync(side, JSON.stringify({
      event: 'child/report',
      payload: { assignmentId: 'assign_twice', parentSessionId: 'sess-twice', status: 'FAILED' },
    }) + '\n', 'utf8')
    // 0 adopted: the store kept the outcome the parent may already have read, and
    // this line is the second one. Nothing is overwritten either way.
    // The assertion that matters is what the file holds: a 0 return alone would
    // also be what a silently dropped line produces.
    assert.equal(hub.adoptLegacyParkedReports().adopted, 0, 'the store already holds this assignment')
    assert.equal(existsSync(side), false, 'the carrier is removed once its line is in the main file')
    const kept = readFileSync(join(rootHome, 'undelivered', 'events.jsonl'), 'utf8')
    assert.match(kept, /assign_twice/, 'the second outcome survives in the main file')
    const stored = JSON.parse(readFileSync(join(rootHome, 'reports', 'parked', 'assign_twice.json'), 'utf8'))
    assert.equal(stored.status, 'COMPLETED', 'the first outcome is untouched')
  } finally {
    rmSync(rootHome, { recursive: true, force: true })
  }
})

test('a side copy of a line the main file keeps leaves with its carrier', () => {
  const rootHome = mkdtempSync(join(tmpdir(), 'director-side-twin-'))
  try {
    const hub = new WorkspaceHub({ root: rootHome })
    mkdirSync(join(rootHome, 'undelivered'), { recursive: true })
    const same = JSON.stringify({
      event: 'child/report',
      payload: { assignmentId: 'assign_twin', parentSessionId: 'sess-twin', status: 'COMPLETED' },
    })
    writeFileSync(join(rootHome, 'undelivered', 'events.jsonl'), same + '\n', 'utf8')
    const side = join(rootHome, 'undelivered', 'events.7777.jsonl')
    writeFileSync(side, same + '\n', 'utf8')
    assert.equal(hub.adoptLegacyParkedReports().adopted, 1, 'the shared outcome is adopted once')
    assert.equal(existsSync(side), false, 'the carrier goes once the main file holds the line')
    const kept = readFileSync(join(rootHome, 'undelivered', 'events.jsonl'), 'utf8')
    assert.equal(kept.includes('assign_twin'), false, 'the adopted line leaves the main file')
  } finally {
    rmSync(rootHome, { recursive: true, force: true })
  }
})

test('one unreadable side file does not take the readable ones with it', () => {
  const rootHome = mkdtempSync(join(tmpdir(), 'director-side-partial-'))
  try {
    const hub = new WorkspaceHub({ root: rootHome })
    mkdirSync(join(rootHome, 'undelivered'), { recursive: true })
    writeFileSync(join(rootHome, 'undelivered', 'events.jsonl'), '', 'utf8')
    writeFileSync(join(rootHome, 'undelivered', 'events.1111.jsonl'), JSON.stringify({
      event: 'child/report',
      payload: { assignmentId: 'assign_good', parentSessionId: 'sess-good', status: 'COMPLETED' },
    }) + '\n', 'utf8')
    // A directory named like a carrier cannot be read as a file; the readable one
    // beside it must still be adopted.
    mkdirSync(join(rootHome, 'undelivered', 'events.2222.jsonl'))
    assert.equal(hub.adoptLegacyParkedReports().adopted, 1, 'the readable carrier was adopted')
    assert.equal(existsSync(join(rootHome, 'undelivered', 'events.1111.jsonl')), false)
    assert.equal(existsSync(join(rootHome, 'undelivered', 'events.2222.jsonl')), true, 'the unreadable carrier stays')
  } finally {
    rmSync(rootHome, { recursive: true, force: true })
  }
})

test('a migration another process is running reports itself as busy, not as done', () => {
  const rootHome = mkdtempSync(join(tmpdir(), 'director-adopt-busy-'))
  try {
    const hub = new WorkspaceHub({ root: rootHome })
    mkdirSync(join(rootHome, 'undelivered'), { recursive: true })
    writeFileSync(join(rootHome, 'undelivered', 'events.jsonl'),
      JSON.stringify({ event: 'child/report', payload: { assignmentId: 'assign_busy', status: 'COMPLETED' } }) + '\n', 'utf8')
    // Another live process holds the lease this host can see.
    writeFileSync(join(rootHome, 'undelivered', '.adopt'), `${hostname()} ${process.pid} ${Date.now()}`, 'utf8')
    assert.deepEqual(hub.adoptLegacyParkedReports(), { busy: true }, 'a busy migration is not a finished one')
    assert.equal(hub.parkedReports().length, 0, 'nothing was adopted while the lease was held')
    // The holder releases, and the next attempt finishes the job.
    rmSync(join(rootHome, 'undelivered', '.adopt'), { force: true })
    assert.equal(hub.adoptLegacyParkedReports().adopted, 1, 'the next attempt adopts the line')
  } finally {
    rmSync(rootHome, { recursive: true, force: true })
  }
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
