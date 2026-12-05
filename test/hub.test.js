import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'

import { WorkspaceHub } from '../lib/hub.js'
import { canonicalRoot, workspaceId } from '../lib/workspace.js'

const roots = []
after(() => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true })
})

const homeRoot = label => {
  const dir = mkdtempSync(join(tmpdir(), `director-hub-${label}-`))
  roots.push(dir)
  return canonicalRoot(dir)
}

const folder = label => {
  const dir = mkdtempSync(join(tmpdir(), `director-ws-${label}-`))
  roots.push(dir)
  mkdirSync(join(dir, '.git'))
  return canonicalRoot(dir)
}

const workspaceFor = root => ({
  workspaceId: workspaceId(root),
  workspaceRoot: root,
  repositoryRoot: root,
})

const writeJson = (path, value) => {
  mkdirSync(join(path, '..'), { recursive: true })
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
}

const readJson = path => JSON.parse(readFileSync(path, 'utf8'))

test('two workspaces open two stores and share one roster', () => {
  const root = homeRoot('two')
  const one = folder('one')
  const two = folder('two')
  const hub = new WorkspaceHub({ root })
  const a = hub.get(workspaceFor(one))
  const b = hub.get(workspaceFor(two))

  assert.notEqual(a.home, b.home)
  assert.equal(a.home, join(root, 'workspaces', workspaceId(one)))
  assert.equal(b.home, join(root, 'workspaces', workspaceId(two)))
  assert.ok(existsSync(join(a.home, 'workspace.json')))
  assert.equal(readJson(join(a.home, 'workspace.json')).id, workspaceId(one))

  // Specialists are defined once, at the root, for every workspace.
  assert.equal(a.dir.agents, join(root, 'agents'))
  assert.equal(b.dir.agents, join(root, 'agents'))
  assert.deepEqual(
    a.listAgents().map(agent => agent.id).sort(),
    hub.global().listAgents().map(agent => agent.id).sort(),
  )
})

test('a task belongs to the workspace that created it and to no other', () => {
  const root = homeRoot('tasks')
  const one = folder('task-one')
  const two = folder('task-two')
  const hub = new WorkspaceHub({ root })
  const a = hub.get(workspaceFor(one))
  const b = hub.get(workspaceFor(two))

  const task = a.addTask({ subject: 'Add the health route.', status: 'QUEUED' }, 'owner')
  assert.equal(task.workspaceId, workspaceId(one))
  assert.equal(task.workspaceRoot, one)
  assert.equal(task.repositoryRoot, one)

  assert.equal(b.getTask(task.id), null, 'another workspace never reads the card')
  assert.deepEqual(b.listTasks(), [])
  assert.equal(b.nextQueued(), null)
  assert.equal(a.getTask(task.id).subject, 'Add the health route.')
})

test('per-workspace settings survive a restart of the hub', () => {
  const root = homeRoot('settings')
  const only = folder('settings')
  const scope = workspaceFor(only)
  const first = new WorkspaceHub({ root })
  first.get(scope).updateConfig({ maxWorkers: 1 }, 'owner')

  const reopened = new WorkspaceHub({ root })
  assert.equal(reopened.get(scope).config.maxWorkers, 1, 'a workspace keeps the limit it was given')
})

test('the legacy store is partitioned by evidence, ambiguous records are quarantined', () => {
  const root = homeRoot('migration')
  const left = folder('legacy-left')
  const right = folder('legacy-right')
  const leftId = workspaceId(left)
  const rightId = workspaceId(right)

  // One task names its workspace directly; one names only a session whose cwd
  // resolves; one names nothing at all.
  writeJson(join(root, 'tasks', 'task_left.json'), { id: 'task_left', subject: 'Left work', workspaceId: leftId, workspaceRoot: left })
  writeJson(join(root, 'sessions', 'session-right.json'), { sessionId: 'session-right', cwd: right })
  writeJson(join(root, 'tasks', 'task_right.json'), { id: 'task_right', subject: 'Right work', sessionId: 'session-right' })
  writeJson(join(root, 'tasks', 'task_orphan.json'), { id: 'task_orphan', subject: 'Orphan work' })
  writeJson(join(root, 'claims', 'task_left.lock'), { taskId: 'task_left', owner: 'ceo' })
  writeJson(join(root, 'workers.json'), {
    version: 1,
    active: [
      { id: 'w_left', agentId: 'coder', sessionId: 'session-right', status: 'running' },
      { id: 'w_orphan', agentId: 'qa', status: 'running' },
    ],
    queue: [],
  })

  const hub = new WorkspaceHub({ root })
  const first = hub.migrate({ snapshot: false })
  assert.equal(first.alreadyComplete, false)
  assert.equal(first.quarantined, 2, 'the orphan task and the orphan worker are both reported')

  assert.ok(existsSync(join(root, 'workspaces', leftId, 'tasks', 'task_left.json')))
  assert.ok(existsSync(join(root, 'workspaces', rightId, 'tasks', 'task_right.json')))
  assert.ok(existsSync(join(root, 'workspaces', leftId, 'claims', 'task_left.lock')))
  assert.ok(existsSync(join(root, 'workspaces', rightId, 'workers.json')))

  // Ambiguous records are preserved, never guessed and never dropped.
  assert.ok(existsSync(join(root, 'workspaces', 'quarantine', 'tasks', 'task_orphan.json')))
  assert.ok(existsSync(join(root, 'workspaces', 'quarantine', 'workers.json')))
  assert.ok(existsSync(join(root, 'tasks', 'task_orphan.json')))
  assert.match(readFileSync(join(root, 'workspaces', 'quarantine', 'REPORT.md'), 'utf8'), /task_orphan\.json/)

  // A second run neither moves nor duplicates anything.
  const again = hub.migrate({ snapshot: false })
  assert.ok(again.journal.completedAt, 'the pass finishes once the loss is accepted')
  assert.equal(hub.migrate({ snapshot: false }).alreadyComplete, true)
  assert.ok(existsSync(join(root, 'workspaces', leftId, 'tasks', 'task_left.json')))
})

test('a record whose destination already holds different content is kept and reported', () => {
  const root = homeRoot('collision')
  const only = folder('collision-ws')
  const id = workspaceId(only)
  writeJson(join(root, 'tasks', 'task_collision.json'), {
    id: 'task_collision',
    subject: 'Collision',
    workspaceId: id,
    workspaceRoot: only,
  })
  // A previous, unrelated write already sits where the record would land.
  writeJson(join(root, 'workspaces', id, 'tasks', 'task_collision.json'), { id: 'someone-else', subject: 'Not this record' })

  const hub = new WorkspaceHub({ root })
  const result = hub.migrate({ snapshot: false })

  assert.ok(existsSync(join(root, 'tasks', 'task_collision.json')), 'the original is never destroyed by a collision')
  assert.equal(readJson(join(root, 'workspaces', id, 'tasks', 'task_collision.json')).id, 'someone-else', 'the other record is never overwritten')
  assert.equal(result.journal.problems.length, 1)
  assert.equal(result.journal.problems[0].kind, 'tasks')
  assert.match(readFileSync(join(root, 'workspaces', 'quarantine', 'REPORT.md'), 'utf8'), /different content/)

  // A re-run repairs nothing by guessing; the collision is reported again.
  const again = hub.migrate({ snapshot: false })
  assert.ok(existsSync(join(root, 'tasks', 'task_collision.json')))
  assert.ok(again.alreadyComplete === false)
})

test('migration takes a snapshot before it moves anything', () => {
  const root = homeRoot('snapshot')
  const only = folder('snapshot-ws')
  writeJson(join(root, 'tasks', 'task_only.json'), { id: 'task_only', subject: 'Only work', workspaceId: workspaceId(only), workspaceRoot: only })
  const hub = new WorkspaceHub({ root })
  const result = hub.migrate()
  assert.ok(result.snapshot, 'the journal names the snapshot it took')
  assert.ok(existsSync(join(result.snapshot, 'tasks', 'task_only.json')))
})

test('a record that names a repository migrates to that workspace, not to a guess', () => {
  const root = homeRoot('evidence')
  const named = folder('evidence-named')
  writeFileSync(join(named, 'README.md'), '# named\n')
  // A card note carries the marker the company itself writes; a description
  // may instead name an absolute path the disk can still confirm.
  writeJson(join(root, 'tasks', 'task_marker.json'), { id: 'task_marker', subject: 'Marker', note: `Repo ${named}\n\nFix the thing.` })
  writeJson(join(root, 'tasks', 'task_path.json'), {
    id: 'task_path',
    subject: 'Path',
    description: `The bug is in ${join(named, 'README.md')} today.`,
  })

  const hub = new WorkspaceHub({ root })
  const result = hub.migrate({ snapshot: false })
  assert.equal(result.quarantined, 0, 'a named repository is enough evidence')
  assert.ok(existsSync(join(root, 'workspaces', workspaceId(named), 'tasks', 'task_marker.json')), 'the marker decides')
  assert.ok(existsSync(join(root, 'workspaces', workspaceId(named), 'tasks', 'task_path.json')), 'an absolute path decides')
})

test('a record that names two repositories is quarantined, never guessed', () => {
  const root = homeRoot('ambiguous')
  const left = folder('amb-left')
  const right = folder('amb-right')
  writeJson(join(root, 'tasks', 'task_two.json'), {
    id: 'task_two',
    subject: 'Two repositories',
    description: `Repo ${left} and Repo ${right}`,
  })

  const hub = new WorkspaceHub({ root })
  const result = hub.migrate({ snapshot: false })
  assert.equal(result.quarantined, 1, 'two candidate repositories is ambiguity')
  assert.ok(existsSync(join(root, 'workspaces', 'quarantine', 'tasks', 'task_two.json')), 'the copy is kept')
  assert.ok(existsSync(join(root, 'tasks', 'task_two.json')), 'the original is left in place')
  assert.match(readFileSync(join(root, 'workspaces', 'quarantine', 'REPORT.md'), 'utf8'), /names 2 repositories/)
})

test('a migrated task stays readable through the workspace that received it', () => {
  const root = homeRoot('readable')
  const only = folder('readable')
  // The legacy record predates workspace identity, so it carries no owner and
  // the store that receives it has to adopt it; hiding it would empty the
  // board on upgrade while the file sat on disk.
  writeJson(join(root, 'tasks', 'task_legacy.json'), {
    id: 'task_legacy',
    subject: 'A task from before this change',
    status: 'PENDING',
    note: `Repo ${only}`,
    createdAt: '2026-01-01T00:00:00.000Z',
  })

  const hub = new WorkspaceHub({ root })
  hub.migrate({ snapshot: false })
  const company = hub.get(workspaceFor(only))

  const task = company.getTask('task_legacy')
  assert.ok(task, 'the migrated task is visible')
  assert.equal(task.workspaceId, workspaceId(only), 'the store stamped its owner')
  assert.deepEqual(company.listTasks().map(entry => entry.id), ['task_legacy'])
  company.updateTask('task_legacy', { status: 'QUEUED' })
  assert.equal(company.getTask('task_legacy').status, 'QUEUED')
  // A record with no priority and no timestamp still sorts and dispatches.
  assert.equal(company.nextQueued()?.id, 'task_legacy', 'and it can be dispatched')
})

test('re-opening a workspace never overwrites a setting the owner changed', () => {
  const root = homeRoot('reseed')
  const only = folder('reseed')
  const scope = workspaceFor(only)
  writeJson(join(root, 'company.json'), { maxWorkers: 3 })

  const first = new WorkspaceHub({ root })
  assert.equal(first.get(scope).config.maxWorkers, 3, 'the root file seeds a new workspace')
  first.get(scope).updateConfig({ maxWorkers: 1 }, 'owner')

  const reopened = new WorkspaceHub({ root, defaults: { maxWorkers: 4 } })
  assert.equal(reopened.get(scope).config.maxWorkers, 1, 'an owner setting outlives the seed')
})

test('the shared roster stays coherent when two workspaces touch it', () => {
  const root = homeRoot('roster')
  const one = folder('roster-one')
  const two = folder('roster-two')
  const hub = new WorkspaceHub({ root })
  const a = hub.get(workspaceFor(one))
  const b = hub.get(workspaceFor(two))

  a.createAgent({ id: 'temp-worker', name: 'QA Temp', role: 'coder', department: 'Engineering' })
  assert.ok(b.getAgent('temp-worker'), 'a specialist created in one workspace is visible in the other')
  assert.ok(hub.global().getAgent('temp-worker'), 'and in the shared roster')

  a.updateAgent('temp-worker', { name: 'Renamed' })
  assert.equal(b.getAgent('temp-worker').name, 'Renamed', 'an update is not masked by a stale cache')

  a.deleteAgent('temp-worker')
  assert.equal(b.getAgent('temp-worker'), null, 'a deletion is not resurrected by the other cache')
  assert.equal(existsSync(join(root, 'agents', 'temp-worker.json')), false)
})

test('an event that names no workspace is parked whole, not discarded', () => {
  const root = homeRoot('parked')
  const hub = new WorkspaceHub({ root })
  hub.parkUndelivered('subagent/end', { id: 'child_lost' })

  const lines = readFileSync(join(root, 'undelivered', 'events.jsonl'), 'utf8').trim().split('\n')
  assert.equal(lines.length, 1)
  assert.deepEqual(JSON.parse(lines[0]).payload, { id: 'child_lost' })
  assert.equal(JSON.parse(lines[0]).event, 'subagent/end')
})

test('a directory without workspace.json is never adopted as a workspace', () => {
  const root = homeRoot('stray')
  const stray = join(root, 'workspaces', 'ws_stray', 'sessions')
  mkdirSync(stray, { recursive: true })
  writeFileSync(join(stray, 'sess-stray.json'), JSON.stringify({ id: 'sess-stray' }), 'utf8')

  const hub = new WorkspaceHub({ root })
  assert.deepEqual(hub.list(), [])
  assert.equal(hub.findBySession('sess-stray'), null)
  assert.equal(existsSync(join(root, 'workspaces', 'ws_stray', 'workspace.json')), false)
})

test('a child stays bound to the workspace that started it, across restarts', () => {
  const root = homeRoot('children')
  const hub = new WorkspaceHub({ root })
  const workspace = { workspaceId: 'ws_child', workspaceRoot: '/tmp/child-repo', repositoryRoot: '/tmp/child-repo' }
  hub.rememberChild('child_1', workspace)

  const reopened = new WorkspaceHub({ root })
  const found = reopened.workspaceForChild('child_1')
  assert.equal(found.workspaceId, 'ws_child')
  assert.equal(found.workspaceRoot, '/tmp/child-repo')
  assert.equal(found.source, 'child')
  assert.equal(reopened.workspaceForChild('child_unknown'), null)
})


test('a migrated workspace is a workspace after a restart, not leftover data', () => {
  const root = homeRoot('migrated-visible')
  const only = folder('migrated-visible-ws')
  const id = workspaceId(only)
  writeJson(join(root, 'tasks', 'task_visible.json'), { id: 'task_visible', subject: 'Visible', workspaceId: id, workspaceRoot: only })

  const first = new WorkspaceHub({ root })
  first.migrate({ snapshot: false })

  // The migration creates the workspace, so it must record the same shape a
  // workspace has when it is opened, plus where it came from.
  const meta = readJson(join(root, 'workspaces', id, 'workspace.json'))
  assert.equal(meta.workspaceId, id)
  assert.equal(meta.workspaceRoot, only)
  assert.equal(meta.repositoryRoot, only)
  assert.equal(meta.source, 'migration')
  assert.ok(meta.createdAt, 'the workspace records when the migration created it')

  // list() only sees directories that carry workspace.json; without it the
  // migrated files would be invisible after a restart and be migrated again.
  const reopened = new WorkspaceHub({ root })
  assert.deepEqual(reopened.list().map(company => company.workspace.id), [id])
  assert.ok(reopened.get(workspaceFor(only)).getTask('task_visible'), 'the migrated task is still readable')
})

test('a legacy session moves only when it names a workspace, and blocks completion until it can', () => {
  const root = homeRoot('session-evidence')
  const only = folder('session-evidence-ws')
  const id = workspaceId(only)
  writeJson(join(root, 'sessions', 'sess-1.json'), { sessionId: 'sess-1', workspaceRoot: only })
  writeJson(join(root, 'sessions', 'sess-orphan.json'), { sessionId: 'sess-orphan' })

  const hub = new WorkspaceHub({ root })
  const result = hub.migrate({ snapshot: false })

  assert.ok(existsSync(join(root, 'workspaces', id, 'sessions', 'sess-1.json')), 'a session that names its workspace moves')
  assert.equal(existsSync(join(root, 'sessions', 'sess-1.json')), false)
  assert.ok(existsSync(join(root, 'sessions', 'sess-orphan.json')), 'a session that names nothing stays in the legacy store')
  assert.equal(
    existsSync(join(root, 'workspaces', 'quarantine', 'sessions', 'sess-orphan.json')),
    false,
    'it is never copied into a guessed workspace',
  )
  assert.deepEqual(result.journal.problems, [{ kind: 'sessions', file: 'sess-orphan.json', reason: 'no workspace evidence' }])
  assert.match(readFileSync(join(root, 'workspaces', 'quarantine', 'REPORT.md'), 'utf8'), /sessions\/sess-orphan\.json/)
  assert.equal(result.journal.completedAt, null, 'an unattributed record blocks completion')
  assert.equal(readJson(join(root, 'migration.json')).completedAt, null)
})

test('a completed journal from the previous format is re-run and rewritten', () => {
  const root = homeRoot('journal-v1')
  writeJson(join(root, 'migration.json'), {
    version: 1,
    startedAt: '2026-01-01T00:00:00.000Z',
    completedAt: '2026-01-01T00:01:00.000Z',
    snapshot: null,
    moved: {},
    quarantined: [],
    problems: [],
  })

  // A move the old pass never finished must not be trusted either.
  writeJson(join(root, 'tasks', 'task_v1.json'), { id: 'task_v1', subject: 'Recorded as moved, still here' })
  const journalPath = join(root, 'migration.json')
  const seeded = readJson(journalPath)
  seeded.moved = {
    'tasks/task_v1.json': 'workspaces/ghost/tasks/task_v1.json',
    'tasks/task_gone.json': 'workspaces/ghost/tasks/task_gone.json',
  }
  writeJson(journalPath, seeded)

  const hub = new WorkspaceHub({ root })
  const result = hub.migrate({ snapshot: false })

  assert.equal(result.journal.moved['tasks/task_v1.json'], undefined, 'a move whose destination is gone is re-run')
  assert.ok(
    result.journal.lost.some(entry => entry.file === 'task_gone.json'),
    'a record a previous pass lost is named instead of forgotten',
  )
  assert.equal(result.alreadyComplete, false, 'a version-1 stamp is never trusted')
  const written = readJson(join(root, 'migration.json'))
  assert.equal(written.version, 2, 'the downgrade reaches the file even when nothing needs moving')
  // A loss is data an earlier pass destroyed: naming it is the whole remedy, and
  // blocking on it would leave the hub half-migrated over data already gone.
  assert.ok(written.lost.length >= 1, 'the loss survives on disk')
  assert.ok(written.completedAt, 'a recorded loss does not hold the pass forever')

  // An operator who accepts the loss clears the entry; the next pass finishes.
  writeJson(journalPath, { ...written, lost: [] })
  const again = hub.migrate({ snapshot: false })
  assert.ok(again.journal.completedAt, 'the pass finishes once the loss is accepted')
  assert.equal(hub.migrate({ snapshot: false }).alreadyComplete, true)
})

test('an accepted record is taken back when its evidence appears', () => {
  const home = homeRoot('late-evidence')
  const workspace = folder('late-evidence')
  writeJson(join(home, 'sessions', 'sess_late.json'), { id: 'sess_late', cwd: null })

  const hub = new WorkspaceHub({ root: home })
  hub.migrate()
  hub.migrate({ accept: true })

  // The record later gains the evidence it was missing: the next pass takes it
  // back instead of leaving an accepted record behind forever.
  writeJson(join(home, 'sessions', 'sess_late.json'), { id: 'sess_late', note: `Repo ${workspace}` })
  new WorkspaceHub({ root: home }).migrate()
  assert.ok(existsSync(join(hub.homeOf(workspaceId(workspace)), 'sessions', 'sess_late.json')), 'the record arrived')
})

test('an operator can accept the records a pass could not place', () => {
  const root = homeRoot('accept-problems')
  writeJson(join(root, 'sessions', 'sess_unknown.json'), { id: 'sess_unknown', startedAt: '2026-01-01T00:00:00.000Z' })

  const hub = new WorkspaceHub({ root })
  const first = hub.migrate({ snapshot: false })
  assert.ok(first.journal.problems.some(entry => entry.file === 'sess_unknown.json'), 'the record is reported')
  assert.equal(first.journal.completedAt, null, 'an unattributed record blocks completion')

  const accepted = hub.migrate({ snapshot: false, accept: true })
  assert.equal(accepted.journal.problems.length, 0)
  assert.ok((accepted.accepted >= 1) || (accepted.journal.closed?.length >= 1), 'the decision is recorded')
  assert.ok(accepted.journal.completedAt, 'the pass can now finish')
  assert.match(readFileSync(join(root, 'workspaces', 'quarantine', 'REPORT.md'), 'utf8'), /sessions\/sess_unknown\.json — .* \(accepted\)/)
})

test('a path in prose is not workspace evidence when no workspace contains it', () => {
  const root = homeRoot('prose-path')
  writeJson(join(root, 'tasks', 'task_prose.json'), {
    id: 'task_prose',
    subject: 'Interpreter',
    description: 'see /usr/bin/env for the interpreter',
  })

  const hub = new WorkspaceHub({ root })
  const result = hub.migrate({ snapshot: false })

  assert.equal(result.quarantined, 1, 'a bare path outside every known workspace is not evidence')
  assert.ok(existsSync(join(root, 'workspaces', 'quarantine', 'tasks', 'task_prose.json')))
  assert.ok(existsSync(join(root, 'tasks', 'task_prose.json')), 'the original is left in place')
  // No workspace was invented from the path.
  assert.deepEqual(readdirSync(join(root, 'workspaces')).filter(name => name !== 'quarantine'), [])
})

test('resuming a partial pass reports an unattributed record once, and clears it when it is resolved', () => {
  const root = homeRoot('resume')
  const only = folder('resume-ws')
  writeJson(join(root, 'sessions', 'sess-later.json'), { sessionId: 'sess-later' })

  const first = new WorkspaceHub({ root })
  const partial = first.migrate({ snapshot: false })
  assert.equal(partial.journal.problems.length, 1)

  // A crash, or simply a second pass, scans the same record again.
  const resumed = first.migrate({ snapshot: false })
  assert.equal(resumed.journal.problems.length, 1, 'a resumed pass does not repeat the entry')
  assert.equal(resumed.journal.completedAt, null)

  // Once the record names its workspace, the next pass finishes the job.
  writeJson(join(root, 'sessions', 'sess-later.json'), { sessionId: 'sess-later', workspaceRoot: only })
  const finished = first.migrate({ snapshot: false })
  assert.equal(finished.journal.problems.length, 0, 'the resolved entry is not carried forward')
  assert.ok(existsSync(join(root, 'workspaces', workspaceId(only), 'sessions', 'sess-later.json')))
  assert.ok(finished.journal.completedAt, 'the pass is complete once every store is placed')
})
