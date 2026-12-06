// Isolation is a storage property, not a view filter. These tests read the
// files the board writes, so a card that leaks would have to be absent from
// the other workspace's file — not merely hidden from its API response.
import assert from 'node:assert/strict'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { after, test } from 'node:test'
import { apply as applyBoard } from '../board/index.js'

const BOARD_FILE = '.dsh-kanban.json'
const dirs = []
const temp = (prefix) => {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}
after(() => {
  for (const dir of dirs) {
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      // A leftover temp directory must never fail the suite.
    }
  }
})

const readJson = (file) => {
  const text = readFileSync(file, 'utf8')
  try {
    return JSON.parse(text)
  } catch (err) {
    throw new Error('expected JSON in ' + file + ': ' + err.message)
  }
}
const laneOf = (board, title) => {
  const lane = board.columns.find((column) => column.title.toLowerCase() === title.toLowerCase())
  assert.ok(lane, 'the board has a "' + title + '" list')
  return lane
}
const storeOf = (home, id) => join(home, 'boards', id)

// One plugin instance serves every workspace, exactly as the host applies the
// module once and resolves each session's workspace from its cwd. A second rig
// on the same home is a plugin reload; a cache-busted import is a restart.
function rig(home, papers, apply = applyBoard) {
  process.env.DSH_KANBAN_HOME = home
  const byId = new Map(papers.map((paper) => [paper.id, paper]))
  const registry = {
    list: async () => papers,
    get: (id) => byId.get(id),
    resolveByPath: async (cwd) => papers.find((paper) => paper.path === cwd),
  }
  const tools = new Map()
  const fsApi = {
    resolve: (path, options) => join((options && options.cwd) || home, path),
    readText: (target) => readFileSync(target, 'utf8'),
    writeText: (target, text) => {
      mkdirSync(dirname(target), { recursive: true })
      writeFileSync(target, text)
    },
  }
  apply({
    get: (name) => (name === 'fs' ? fsApi : name === 'workspaceRegistry' ? registry : undefined),
    inject: () => {},
    effect: (fn) => fn(),
    tools: {
      register: (tool) => {
        tools.set(tool.name, tool)
        return () => {}
      },
    },
  })
  const open = (id) => {
    const paper = byId.get(id)
    assert.ok(paper, 'the workspace is registered: ' + id)
    const exec = { agent: { session: { id: 'session-' + id, header: { cwd: paper.path } } } }
    return {
      run: (name, args = {}) => tools.get(name).execute(args, exec),
      workspaceId: id,
      store: storeOf(home, id),
      file: join(storeOf(home, id), BOARD_FILE),
    }
  }
  return { open, home }
}

test('three workspaces share the lists and keep their own cards', async () => {
  const home = temp('director-kanban-isolation-home-')
  const papers = ['a', 'b', 'c'].map((name) => ({
    id: 'ws-' + name,
    path: temp('director-kanban-isolation-' + name + '-'),
    title: name.toUpperCase(),
  }))
  const { open } = rig(home, papers)
  const boardOf = async (harness) => (await harness.run('kanban_get')).board
  const a = open('ws-a')
  const b = open('ws-b')
  const c = open('ws-c')

  // A list is shared vocabulary: created once, every workspace sees it with the
  // same id, and it lives in the one global lanes file.
  const boardA = (await a.run('kanban_get')).board
  const added = (await a.run('kanban_add_column', { title: 'Blocked' })).board
  const blockedId = laneOf(added, 'Blocked').id
  assert.ok(existsSync(join(home, 'lanes.json')), 'lists live in the shared lanes file')
  assert.deepEqual(readJson(join(home, 'lanes.json')).columns.map((column) => column.title), [
    'Todo', 'In Progress', 'Review', 'Done', 'Blocked',
  ])
  const boardB = (await b.run('kanban_get')).board
  const boardC = (await c.run('kanban_get')).board
  assert.equal(laneOf(boardB, 'Blocked').id, blockedId, 'the list id is stable across workspaces')
  assert.equal(laneOf(boardC, 'Blocked').id, blockedId, 'every workspace sees the same list set')

  const cardA = await a.run('kanban_add_card', {
    title: 'Only in A', note: 'a-private-note', columnId: laneOf(boardA, 'In Progress').id,
  })
  const cardB = await b.run('kanban_add_card', { title: 'Only in B', columnId: laneOf(boardB, 'Todo').id })
  const cardC = await c.run('kanban_add_card', { title: 'Only in C', columnId: laneOf(boardC, 'Review').id })

  const viewA = (await a.run('kanban_get')).board
  const viewB = (await b.run('kanban_get')).board
  const viewC = (await c.run('kanban_get')).board
  assert.deepEqual(viewA.cards.map((card) => card.id), [cardA.cardId], 'A sees only its own card')
  assert.deepEqual(viewB.cards.map((card) => card.id), [cardB.cardId], 'B sees only its own card')
  assert.deepEqual(viewC.cards.map((card) => card.id), [cardC.cardId], 'C sees only its own card')

  // Card APIs refuse a card that belongs to another workspace.
  for (const [reader, foreign] of [[b, cardA], [c, cardA], [a, cardB]]) {
    const read = await reader.run('kanban_get_card', { id: foreign.cardId })
    assert.equal(read.ok, false, 'a foreign card cannot be read')
    assert.match(read.message, /not found/i)
    const moved = await reader.run('kanban_move_card', { id: foreign.cardId, columnId: laneOf(await boardOf(reader), 'Done').id })
    assert.equal(moved.ok, false, 'a foreign card cannot be moved')
    const deleted = await reader.run('kanban_delete_card', { id: foreign.cardId })
    assert.equal(deleted.ok, false, 'a foreign card cannot be deleted')
  }

  // Activities are part of the store, so another workspace's history never
  // arrives with the shared list vocabulary.
  const diskA = readJson(a.file)
  const diskB = readJson(b.file)
  assert.ok(
    diskA.activities.filter((activity) => activity.cardId).every((activity) => activity.cardId === cardA.cardId),
    'A records only its own card activity',
  )
  assert.ok(!JSON.stringify(diskB.activities).includes(cardA.cardId), 'B never records A\'s card activity')

  // The file on disk is the real boundary, not the response.
  const fileA = readFileSync(a.file, 'utf8')
  const fileB = readFileSync(b.file, 'utf8')
  assert.ok(!fileA.includes(cardB.cardId), 'A\'s store does not contain B\'s card')
  assert.ok(!fileB.includes(cardA.cardId), 'B\'s store does not contain A\'s card')
  assert.ok(!fileB.includes('a-private-note'), 'B\'s store does not contain A\'s note')
  assert.ok(!fileA.includes(cardC.cardId) && !fileB.includes(cardC.cardId), 'C\'s card never leaks')
  assert.ok(!existsSync(join(home, BOARD_FILE)), 'no shared card file is written any more')

  // A reload is a fresh module state reading the same stores.
  const reloaded = rig(home, papers)
  const reloadedA = reloaded.open('ws-a')
  const reloadedB = reloaded.open('ws-b')
  const reloadedC = reloaded.open('ws-c')
  assert.deepEqual((await reloadedA.run('kanban_get')).board.cards, viewA.cards, 'A reloads its own cards')
  assert.deepEqual((await reloadedB.run('kanban_get')).board.cards, viewB.cards, 'B reloads its own cards')
  assert.deepEqual((await reloadedC.run('kanban_get')).board.cards, viewC.cards, 'C reloads its own cards')

  // A restart re-imports the plugin from scratch against the same home.
  const restarted = await import('../board/index.js?restart=' + Date.now())
  const afterRestart = rig(home, papers, restarted.apply)
  assert.deepEqual((await afterRestart.open('ws-a').run('kanban_get')).board.cards, viewA.cards, 'A survives a restart')
  assert.deepEqual((await afterRestart.open('ws-b').run('kanban_get')).board.cards, viewB.cards, 'B survives a restart')
  assert.deepEqual((await afterRestart.open('ws-c').run('kanban_get')).board.cards, viewC.cards, 'C survives a restart')
})

test('removing a list keeps the cards that were in it', async () => {
  const home = temp('director-kanban-delete-home-')
  const paper = { id: 'ws-delete', path: temp('director-kanban-delete-ws-'), title: 'Delete' }
  const { open } = rig(home, [paper])
  const harness = open('ws-delete')
  const board = (await harness.run('kanban_get')).board
  const review = laneOf(board, 'Review')
  const created = await harness.run('kanban_add_card', { title: 'Survivor', columnId: review.id })

  const removed = await harness.run('kanban_delete_column', { id: review.id })
  assert.equal(removed.ok, true)
  assert.match(removed.message, /cards moved to/i)

  const after = (await harness.run('kanban_get')).board
  assert.ok(!after.columns.some((column) => column.id === review.id), 'the list is gone')
  const survivor = after.cards.find((card) => card.id === created.cardId)
  assert.ok(survivor, 'the card is not destroyed with its list')
  assert.equal(survivor.columnId, after.columns[0].id, 'the card moves to the first list')
  assert.ok(readFileSync(harness.file, 'utf8').includes(created.cardId), 'the card is still on disk')
})

test('the shared board partitions by repository evidence and quarantines the rest', async () => {
  const home = temp('director-kanban-legacy-home-')
  const dirsBy = {
    b: temp('director-kanban-legacy-b-'),
    c: temp('director-kanban-legacy-c-'),
    unknown: join(temp('director-kanban-legacy-outside-'), 'nobody'),
  }
  const papers = [
    { id: 'ws-legacy-b', path: dirsBy.b, title: 'Legacy B' },
    { id: 'ws-legacy-c', path: dirsBy.c, title: 'Legacy C' },
  ]
  // The board learns roots from the records the plugin wrote to disk, even when
  // the live registry is empty during startup (list() is deliberately empty).
  for (const paper of papers) {
    mkdirSync(join(home, 'workspaces', paper.id), { recursive: true })
    writeFileSync(
      join(home, 'workspaces', paper.id, 'workspace.json'),
      JSON.stringify({ id: paper.id, workspaceRoot: paper.path, root: paper.path, repositoryRoot: paper.path }),
    )
  }

  const legacyCard = (id, note) => ({
    id,
    columnId: 'c1',
    title: 'Card ' + id,
    note,
    label: 'bug',
    priority: 'high',
    dueDate: null,
    completedAt: null,
    createdAt: '2026-11-01T10:00:00.000Z',
    images: [],
    comments: [{ id: 'm-' + id, content: 'kept', source: 'human', createdAt: '2026-11-01T10:01:00.000Z' }],
  })
  const legacy = {
    schemaVersion: 8,
    completedColumnId: 'c3',
    columns: [
      { id: 'c1', title: 'Todo' },
      { id: 'c2', title: 'Blocked' },
      { id: 'c3', title: 'Done' },
    ],
    labels: [{ name: 'bug', color: '#f87171' }],
    cards: [
      // The trailing comma travels with a path written inside a sentence.
      legacyCard('k-one', 'Repo ' + dirsBy.b + ', touched today'),
      legacyCard('k-two', 'Repo ' + dirsBy.b + ' and Repo ' + dirsBy.c),
      legacyCard('k-none', 'no repository named here'),
      legacyCard('k-unknown', 'Repo ' + dirsBy.unknown),
    ],
    activities: [
      { id: 'a-one', ts: '2026-11-01T00:00:00.000Z', cardId: 'k-one', type: 'card/created', source: 'human' },
      { id: 'a-two', ts: '2026-11-01T00:00:01.000Z', cardId: 'k-two', type: 'card/created', source: 'human' },
    ],
    settings: { retentionHours: 24 },
  }
  writeFileSync(join(home, BOARD_FILE), JSON.stringify(legacy))
  writeFileSync(join(home, 'lanes.json'), JSON.stringify({ columns: [{ id: 'c1', title: 'Todo' }], labels: [] }))

  const { open } = rig(home, papers)
  const b = open('ws-legacy-b')
  const board = (await b.run('kanban_get')).board

  assert.deepEqual(board.cards.map((card) => card.id), ['k-one'], 'only the card that names B lands in B')
  const kept = (await b.run('kanban_get_card', { id: 'k-one' })).card
  assert.equal(kept.title, 'Card k-one')
  assert.equal(kept.note, 'Repo ' + dirsBy.b + ', touched today', 'the note is preserved byte for byte')
  assert.equal(kept.priority, 'high')
  assert.equal(kept.label, 'bug')
  assert.deepEqual(kept.comments.map((comment) => comment.id), ['m-k-one'], 'comments travel with the card')

  assert.deepEqual(
    readJson(b.file).cards.map((card) => card.id),
    ['k-one'],
    'the destination store holds exactly the routed card',
  )
  assert.ok(
    !existsSync(join(storeOf(home, 'ws-legacy-c'), BOARD_FILE)),
    'a workspace with no evidence gets no store and no cards',
  )

  const quarantine = readJson(join(home, 'boards', 'quarantine', 'legacy-cards.json'))
  assert.deepEqual(quarantine.cards.map((card) => card.id).sort(), ['k-none', 'k-two', 'k-unknown'])
  assert.deepEqual(
    readJson(b.file).activities.map((activity) => activity.cardId),
    ['k-one'],
    'a store keeps only the history of the cards it received',
  )
  assert.deepEqual(
    quarantine.activities.map((activity) => activity.cardId),
    ['k-two'],
    'a quarantined card keeps its history',
  )
  const report = readFileSync(join(home, 'boards', 'quarantine', 'REPORT.md'), 'utf8')
  assert.match(report, /- k-two — multiple-repositories:/, 'the ambiguous card is reported with its reason')
  assert.match(report, /- k-none — no-repository/, 'the card with no evidence is reported')
  assert.match(report, /- k-unknown — repository-not-known:/, 'an unknown path is reported, not guessed')
  assert.ok(!report.includes('k-one'), 'the routed card is not reported as quarantined')

  // Nothing is deleted: the original becomes archived evidence with one stamp.
  const archived = readdirSync(home).filter((name) => name.startsWith(BOARD_FILE + '.migrated-'))
  assert.equal(archived.length, 1, 'the original is renamed exactly once')
  assert.ok(!existsSync(join(home, BOARD_FILE)), 'the shared card file is gone from its old name')
  assert.ok(readJson(join(home, 'boards', 'legacy-board-journal.json')).completedAt, 'the pass records its completion')

  // Lists and labels stay shared and are merged without duplicating a title.
  const lanes = readJson(join(home, 'lanes.json'))
  assert.deepEqual(lanes.columns.map((column) => column.title), ['Todo', 'Blocked', 'Done'])
  assert.equal(laneOf(board, 'Blocked').id, 'c2', 'the shared list keeps its canonical id')
  assert.deepEqual(lanes.labels.map((label) => label.name), ['bug'])

  // A second pass is a no-op: same bytes, same cards, no new archive.
  const snapshot = {
    store: readFileSync(b.file, 'utf8'),
    quarantine: readFileSync(join(home, 'boards', 'quarantine', 'legacy-cards.json'), 'utf8'),
    report,
    lanes: readFileSync(join(home, 'lanes.json'), 'utf8'),
  }
  const second = open('ws-legacy-b')
  assert.deepEqual((await second.run('kanban_get')).board.cards.map((card) => card.id), ['k-one'])
  assert.equal(readFileSync(b.file, 'utf8'), snapshot.store, 'the store is untouched by a second run')
  assert.equal(
    readFileSync(join(home, 'boards', 'quarantine', 'legacy-cards.json'), 'utf8'),
    snapshot.quarantine,
    'no card is quarantined twice',
  )
  assert.equal(readFileSync(join(home, 'boards', 'quarantine', 'REPORT.md'), 'utf8'), snapshot.report)
  assert.equal(readFileSync(join(home, 'lanes.json'), 'utf8'), snapshot.lanes, 'lists are not rewritten with duplicates')
  assert.equal(readdirSync(home).filter((name) => name.startsWith(BOARD_FILE + '.migrated-')).length, 1)
})

test('a crashed migration resumes from its journal without duplicating a card', async () => {
  const home = temp('director-kanban-resume-home-')
  const dirB = temp('director-kanban-resume-b-')
  const papers = [{ id: 'ws-resume-b', path: dirB, title: 'Resume B' }]
  mkdirSync(join(home, 'workspaces', papers[0].id), { recursive: true })
  writeFileSync(
    join(home, 'workspaces', papers[0].id, 'workspace.json'),
    JSON.stringify({ id: papers[0].id, root: dirB }),
  )
  const card = (id, note) => ({
    id,
    columnId: 'c1',
    title: 'Card ' + id,
    note,
    label: null,
    priority: 'medium',
    dueDate: null,
    completedAt: null,
    createdAt: '2026-11-02T10:00:00.000Z',
    images: [],
    comments: [],
  })
  const legacy = {
    schemaVersion: 8,
    completedColumnId: null,
    columns: [{ id: 'c1', title: 'Todo' }],
    labels: [],
    cards: [card('k-merged', 'Repo ' + dirB), card('k-left', 'no repository named here')],
    activities: [],
    settings: { retentionHours: 48 },
  }
  writeFileSync(join(home, BOARD_FILE), JSON.stringify(legacy))

  // A previous pass merged k-merged, journalled the decision and crashed before
  // renaming the source. The destination store already holds the card.
  const storeDir = storeOf(home, papers[0].id)
  const store = {
    schemaVersion: 8,
    completedColumnId: null,
    columns: [{ id: 'c1', title: 'Todo' }],
    labels: [],
    cards: [card('k-merged', 'Repo ' + dirB)],
    activities: [],
    settings: { retentionHours: 48 },
  }
  mkdirSync(storeDir, { recursive: true })
  writeFileSync(join(storeDir, BOARD_FILE), JSON.stringify(store))
  const stamp = '2026-12-01T00-00-00-000Z'
  writeFileSync(
    join(home, 'boards', 'legacy-board-journal.json'),
    JSON.stringify({
      version: 1,
      source: join(home, BOARD_FILE),
      stamp,
      routed: { 'k-merged': { destination: papers[0].id, reason: 'repository:' + dirB } },
    }),
  )

  const { open } = rig(home, papers)
  const board = (await open(papers[0].id).run('kanban_get')).board
  assert.deepEqual(board.cards.map((entry) => entry.id), ['k-merged'], 'the merged card is not duplicated')
  assert.equal(
    readJson(join(storeDir, BOARD_FILE)).cards.filter((entry) => entry.id === 'k-merged').length,
    1,
    'the store still holds exactly one copy',
  )
  const quarantine = readJson(join(home, 'boards', 'quarantine', 'legacy-cards.json'))
  assert.deepEqual(quarantine.cards.map((entry) => entry.id), ['k-left'], 'the remaining card is resolved on resume')
  assert.deepEqual(
    readdirSync(home).filter((name) => name.startsWith(BOARD_FILE + '.migrated-')),
    [BOARD_FILE + '.migrated-' + stamp],
    'the resume keeps the journalled stamp, so the rename happens once',
  )
  assert.ok(!existsSync(join(home, BOARD_FILE)))
  assert.ok(readJson(join(home, 'boards', 'legacy-board-journal.json')).completedAt)
})

test('the live shared board partitions by its recorded repositories', async (t) => {
  const live = join(homedir(), '.dsh', 'sutra-orchestra')
  const entries = existsSync(live) ? readdirSync(live) : []
  const migratedName = entries.find((name) => name.startsWith(BOARD_FILE + '.migrated-'))
  const source = existsSync(join(live, BOARD_FILE))
    ? join(live, BOARD_FILE)
    : migratedName
      ? join(live, migratedName)
      : null
  if (!source) {
    t.skip('no live shared board on this machine')
    return
  }

  // Copy, never touch the live home: the migration is validated against the
  // exact bytes the plugin accumulated.
  const home = temp('director-kanban-live-home-')
  writeFileSync(join(home, BOARD_FILE), readFileSync(source))
  const liveWorkspaces = join(live, 'workspaces')
  const records = []
  if (existsSync(liveWorkspaces)) {
    for (const entry of readdirSync(liveWorkspaces, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const file = join(liveWorkspaces, entry.name, 'workspace.json')
      if (!existsSync(file)) continue
      const record = readJson(file)
      const root = record.workspaceRoot || record.root || record.repositoryRoot || record.path
      if (!root) continue
      records.push({ id: record.id || entry.name, path: root, title: record.title || entry.name })
      mkdirSync(join(home, 'workspaces', record.id || entry.name), { recursive: true })
      cpSync(file, join(home, 'workspaces', record.id || entry.name, 'workspace.json'))
    }
  }
  // A record names a checkout by path; the checkout may live under any prefix,
  // so the last segment is what identifies the repository here.
  const byRepo = (name) => records.find((record) => {
    const parts = String(record.path ?? '').split(/[\\/]/).filter(Boolean)
    return parts.at(-1) === name
  })
  const tooltrim = byRepo('tooltrim-goals')
  const director = byRepo('dsh-director')
  if (!tooltrim || !director) {
    t.skip('the live records do not name both repositories')
    return
  }

  const { open } = rig(home, records)
  const tooltrimBoard = (await open(tooltrim.id).run('kanban_get')).board
  const directorBoard = (await open(director.id).run('kanban_get')).board
  assert.equal(tooltrimBoard.cards.length, 3, 'three cards name the tooltrim-goals repository')
  assert.equal(directorBoard.cards.length, 2, 'two cards name the dsh-director repository')

  const quarantine = readJson(join(home, 'boards', 'quarantine', 'legacy-cards.json'))
  assert.equal(quarantine.cards.length, 5, 'the five cards with no repository evidence are quarantined')

  const ids = [
    ...readJson(join(storeOf(home, tooltrim.id), BOARD_FILE)).cards,
    ...readJson(join(storeOf(home, director.id), BOARD_FILE)).cards,
    ...quarantine.cards,
  ].map((card) => card.id)
  assert.equal(new Set(ids).size, ids.length, 'no card is in two stores')
  const sourceBoard = readJson(source)
  assert.equal(ids.length, sourceBoard.cards.length, 'every source card is accounted for exactly once')
})

test('a completed journal finishes the cleanup instead of partitioning again', async () => {
  const home = temp('director-kanban-cleanup-home-')
  const dirB = temp('director-kanban-cleanup-b-')
  const papers = [{ id: 'ws-cleanup-b', path: dirB, title: 'Cleanup B' }]
  mkdirSync(join(home, 'workspaces', papers[0].id), { recursive: true })
  writeFileSync(
    join(home, 'workspaces', papers[0].id, 'workspace.json'),
    JSON.stringify({ id: papers[0].id, root: dirB }),
  )
  writeFileSync(
    join(home, BOARD_FILE),
    JSON.stringify({
      schemaVersion: 8,
      completedColumnId: null,
      columns: [{ id: 'c1', title: 'Todo' }],
      labels: [],
      cards: [
        {
          id: 'k-cleanup',
          columnId: 'c1',
          title: 'Cleanup card',
          note: 'Repo ' + dirB,
          label: null,
          priority: 'medium',
          dueDate: null,
          completedAt: null,
          createdAt: '2026-11-02T10:00:00.000Z',
          images: [],
          comments: [],
        },
      ],
      activities: [],
      settings: { retentionHours: 48 },
    }),
  )

  const first = rig(home, papers)
  await first.open('ws-cleanup-b').run('kanban_get')
  const archive = readdirSync(home).find((name) => name.startsWith(BOARD_FILE + '.migrated-'))
  assert.ok(archive, 'the pass archived the source')
  // A crash between the journal and the unlink leaves the source behind next to
  // a completed journal; the next load must finish that step, not partition again.
  cpSync(join(home, archive), join(home, BOARD_FILE))

  const restarted = await import('../board/index.js?cleanup=' + Date.now())
  const afterRestart = rig(home, papers, restarted.apply)
  await afterRestart.open('ws-cleanup-b').run('kanban_get')
  assert.equal(existsSync(join(home, BOARD_FILE)), false, 'a completed journal removes the leftover source')
  const store = readJson(join(storeOf(home, 'ws-cleanup-b'), BOARD_FILE))
  assert.equal(store.cards.length, 1, 'the card stays exactly once')
})
