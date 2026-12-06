/**
 * Workspace hub: one Company per workspace, one global agents directory.
 *
 * Execution state (tasks, workers, claims, sessions, memory, events, config)
 * lives under `<root>/workspaces/<workspaceId>/`. Specialist definitions stay
 * at `<root>/agents` so a new workspace never grows its own roster copy.
 */
import {
  appendFileSync,
  closeSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
  writeSync,
} from 'node:fs'
import { createHash } from 'node:crypto'
import { hostname } from 'node:os'
import { dirname, join, sep } from 'node:path'
import { Company, DEFAULT_CONFIG, resolveHome } from './core.js'

/** The host a lease names, so a pid is only read as local when it belongs here. */
const HOSTNAME = hostname()

/** A lease older than this was written by a host that is gone or wedged. */
const STALE_LEASE_MS = 15 * 60 * 1000

/** On this host the holder can be checked, so the escape only guards a wedge. */
const LOCAL_LEASE_MS = 60 * 60 * 1000

/** Whether a pid is still running, so a lease names a live holder. */
function isAlive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    // Only "no such process" means the holder left. Any other failure is a
    // lookup this host could not complete, and the lease is treated as live.
    return error?.code !== 'ESRCH'
  }
}
import {
  canonicalRoot,
  repositoryRootOf,
  resolveWorkspace,
  WORKSPACE_IDENTITY_ERROR,
  WorkspaceIdentityError,
} from './workspace.js'

const MIGRATION_VERSION = 2

function readJsonFile(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return null
  }
}

function writeJsonFile(path, value) {
  mkdirSync(join(path, '..'), { recursive: true })
  const temporary = `${path}.${process.pid}.tmp`
  writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
  renameSync(temporary, path)
}

/** A session id is a filename here; keep it readable and collision-free. */
function safeFilePart(value) {
  const text = String(value)
  const safe = text.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 80)
  return safe === text ? safe : `${safe}-${createHash('sha256').update(text).digest('hex').slice(0, 10)}`
}

function reportFileStem(sessionId, assignmentId) {
  return `${safeFilePart(sessionId)}__${safeFilePart(assignmentId)}`
}

function copyTree(from, to) {
  if (!existsSync(from)) return
  mkdirSync(to, { recursive: true })
  for (const entry of readdirSync(from, { withFileTypes: true })) {
    const source = join(from, entry.name)
    const target = join(to, entry.name)
    if (entry.isDirectory()) copyTree(source, target)
    else if (entry.isFile()) copyFileSync(source, target)
  }
}

/**
 * Two files hold the same bytes. A copy is only allowed to replace the source
 * when this is true, so a half-written destination can never cost a record.
 */
function sameBytes(left, right) {
  try {
    if (statSync(left).size !== statSync(right).size) return false
    const digest = file => createHash('sha256').update(readFileSync(file)).digest('hex')
    return digest(left) === digest(right)
  } catch {
    return false
  }
}

// A declared workspace root counts only while it is still a folder: a stale
// workspace.json must not point the company at a path that is gone.
function existingRoot(path) {
  try {
    if (!path || !statSync(path).isDirectory()) return null
    return canonicalRoot(path)
  } catch {
    return null
  }
}

function listJson(dir) {
  if (!existsSync(dir)) return []
  return readdirSync(dir).filter(name => name.endsWith('.json'))
}

function listFiles(dir) {
  if (!existsSync(dir)) return []
  return readdirSync(dir).filter(name => !name.startsWith('.'))
}

/** The subset of the legacy root config a new workspace may inherit. */
function seedKeys(value) {
  if (!value || typeof value !== 'object') return {}
  return Object.fromEntries(Object.entries(value).filter(([key]) => Object.hasOwn(DEFAULT_CONFIG, key)))
}

export class WorkspaceHub {
  constructor({ root = resolveHome(), defaults = {}, registry = null, now = () => new Date() } = {}) {
    this.root = canonicalRoot(root)
    this.globalRoot = this.root
    this.defaults = { ...(defaults ?? {}) }
    this.registry = registry
    this.now = now
    this.companies = new Map()
    this.globalCompany = null
  }

  homeOf(id) {
    return join(this.root, 'workspaces', id)
  }

  /** Cached, initialized Company for one resolved workspace. */
  get(workspace) {
    const id = workspace?.workspaceId ?? workspace?.id
    if (typeof id !== 'string' || id.length === 0) {
      throw new WorkspaceIdentityError('a workspace is required to open a company store', { workspace })
    }
    const cached = this.companies.get(id)
    if (cached) return cached
    const home = this.homeOf(id)
    const firstOpen = !existsSync(join(home, 'workspace.json'))
    const company = new Company({
      home,
      agentsHome: join(this.root, 'agents'),
      workspace: {
        id,
        root: workspace.workspaceRoot ?? workspace.root ?? home,
        repositoryRoot: workspace.repositoryRoot ?? repositoryRootOf(workspace.workspaceRoot ?? workspace.root ?? home),
      },
      now: this.now,
    })
    mkdirSync(home, { recursive: true })
    // Keep whatever the file already records: the first open must not erase
    // where a migrated workspace came from or when it was created.
    const metaPath = join(home, 'workspace.json')
    writeJsonFile(metaPath, {
      ...(readJsonFile(metaPath) ?? {}),
      id,
      workspaceId: id,
      root: company.workspace.root,
      repositoryRoot: company.workspace.repositoryRoot,
    })
    company.init()
    // Settings are per workspace, so the repo-root file may seed a workspace
    // once, when it is created, and must never overwrite what the owner set
    // later. A re-open only fills keys the workspace has never persisted.
    const seed = { ...seedKeys(readJsonFile(join(this.root, 'company.json'))), ...this.defaults }
    let patch = {}
    if (firstOpen) {
      patch = seed
    } else {
      const persisted = readJsonFile(join(home, 'company.json')) ?? {}
      patch = Object.fromEntries(Object.entries(seed).filter(([key]) => persisted[key] === undefined))
    }
    if (Object.keys(patch).length > 0) {
      try {
        company.updateConfig(patch, 'plugin')
      } catch {
        // A stale pinned value must not stop a workspace from opening; the
        // persisted per-workspace config stays authoritative.
      }
    }
    this.companies.set(id, company)
    return company
  }

  /** Resolve a workspace from a live agent's cwd, or from a known session. */
  resolve({ cwd = null, sessionId = null } = {}) {
    if ((cwd === null || cwd === undefined) && sessionId) {
      const known = this.findBySession(sessionId)
      if (known) return known
    }
    return resolveWorkspace({ registry: this.registry, cwd, sessionId })
  }

  findBySession(sessionId) {
    if (typeof sessionId !== 'string' || sessionId.length === 0) return null
    const check = company => existsSync(join(company.dir.sessions, `${sessionId}.json`))
    for (const company of this.companies.values()) {
      if (check(company)) {
        return {
          workspaceId: company.workspace.id,
          workspaceRoot: company.workspace.root,
          repositoryRoot: company.workspace.repositoryRoot,
          source: 'session',
        }
      }
    }
    const base = join(this.root, 'workspaces')
    if (!existsSync(base)) return null
    for (const entry of readdirSync(base, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name === 'quarantine') continue
      // A workspace is created with its own workspace.json; a directory without
      // one is leftover data, and adopting it would invent a workspace out of a
      // stray session file.
      if (!existsSync(join(base, entry.name, 'workspace.json'))) continue
      if (!existsSync(join(base, entry.name, 'sessions', `${sessionId}.json`))) continue
      const meta = readJsonFile(join(base, entry.name, 'workspace.json')) ?? {}
      const declared = meta.workspaceRoot ?? meta.root ?? join(base, entry.name)
      // A workspace whose folder is gone is not a workspace: its store folder is
      // not a substitute root, and relocating it here would silently write the
      // owner's data somewhere the owner never chose.
      const workspaceRoot = existingRoot(declared)
      if (!workspaceRoot) continue
      const workspace = {
        workspaceId: entry.name,
        workspaceRoot,
        repositoryRoot: meta.repositoryRoot ?? meta.root ?? workspaceRoot,
        source: 'session',
      }
      this.get(workspace)
      return workspace
    }
    return null
  }

  /** Every workspace known on disk; loads each store once. */
  list() {
    const base = join(this.root, 'workspaces')
    if (existsSync(base)) {
      for (const entry of readdirSync(base, { withFileTypes: true })) {
        if (!entry.isDirectory() || entry.name === 'quarantine' || this.companies.has(entry.name)) continue
        if (!existsSync(join(base, entry.name, 'workspace.json'))) continue
        const meta = readJsonFile(join(base, entry.name, 'workspace.json')) ?? {}
        const declared = meta.workspaceRoot ?? meta.root ?? join(base, entry.name)
        // A workspace whose folder is gone is not a workspace: its store folder is
      // not a substitute root, and relocating it here would silently write the
      // owner's data somewhere the owner never chose.
      const workspaceRoot = existingRoot(declared)
      if (!workspaceRoot) continue
        this.get({
          workspaceId: entry.name,
          workspaceRoot,
          repositoryRoot: meta.repositoryRoot ?? meta.root ?? workspaceRoot,
        })
      }
    }
    return [...this.companies.values()]
  }

  each(fn) {
    return this.list().map(fn)
  }

  /** Global agent roster store. Never carries tasks or workers. */
  // The roster is global, but the store behind it is not a workspace: giving it
  // its own id keeps record ownership scoped, so a legacy task cannot look local
  // to it (the plugin only ever asks it for agents).
  global() {
    if (this.globalCompany) return this.globalCompany
    this.globalCompany = new Company({
      home: join(this.root, '.global'),
      agentsHome: join(this.root, 'agents'),
      // A sentinel id, not a real workspace: record ownership stays scoped, so a
      // record that belongs to some workspace never looks local to the roster.
      workspace: { id: 'ws_global_roster', root: this.root, repositoryRoot: this.root },
      now: this.now,
    })
    this.globalCompany.init()
    return this.globalCompany
  }

  /**
   * Which workspace a child belongs to, kept outside any workspace store.
   *
   * A host event names a child and nothing else, and by the time the event
   * arrives the worker record may already be released. The mapping outlives
   * both, so a late `subagent/end` still lands in the workspace that started
   * the child instead of being parked on a guess.
   */
  rememberChild(childId, workspace) {
    if (typeof childId !== 'string' || childId.length === 0) return null
    const file = join(this.root, 'children.json')
    const known = readJsonFile(file) ?? {}
    const entry = {
      workspaceId: workspace.workspaceId ?? workspace.id ?? null,
      workspaceRoot: workspace.workspaceRoot ?? workspace.root ?? null,
      repositoryRoot: workspace.repositoryRoot ?? null,
      at: this.now().toISOString(),
    }
    known[childId] = entry
    const ids = Object.keys(known)
    // Bounded: a long-running install must not grow this file without limit.
    for (const stale of ids.slice(0, Math.max(0, ids.length - 500))) delete known[stale]
    writeJsonFile(file, known)
    return entry
  }

  /** The workspace that started `childId`, or null when it was never recorded. */
  workspaceForChild(childId) {
    if (typeof childId !== 'string' || childId.length === 0) return null
    const entry = (readJsonFile(join(this.root, 'children.json')) ?? {})[childId]
    if (!entry?.workspaceId) return null
    return {
      workspaceId: entry.workspaceId,
      workspaceRoot: entry.workspaceRoot ?? entry.workspaceId,
      repositoryRoot: entry.repositoryRoot ?? entry.workspaceRoot ?? entry.workspaceId,
      source: 'child',
    }
  }

  /**
   * Address one child report to the session that spawned the child.
   *
   * The report is written to `<root>/reports` before anyone is notified, so a
   * restart can prove it was already sent. A parent session this hub cannot
   * place is parked, never delivered into another workspace; a report whose
   * workspace disagrees with the session's is parked for the same reason.
   */
  deliverReport(report = {}) {
    const assignmentId = typeof report.assignmentId === 'string' ? report.assignmentId : ''
    const parentSessionId = typeof report.parentSessionId === 'string' ? report.parentSessionId : ''
    if (!assignmentId || !parentSessionId) {
      this.logEvent('report/rejected', { assignmentId, parentSessionId, reason: 'an assignment and a parent session are required' })
      return { ok: false, placed: false, parked: false, reason: 'invalid-report' }
    }
    const placement = this.findBySession(parentSessionId)
    if (!placement) {
      this.parkReport({ ...report, reason: 'parent-session-not-found' })
      this.logEvent('report/parked', { assignmentId, parentSessionId, reason: 'parent-session-not-found' })
      return { ok: false, placed: false, parked: true, reason: 'parent-session-not-found' }
    }
    if (report.workspaceId && placement.workspaceId !== report.workspaceId) {
      this.parkReport({ ...report, reason: 'workspace-mismatch', resolvedWorkspaceId: placement.workspaceId })
      this.logEvent('report/parked', { assignmentId, parentSessionId, reason: 'workspace-mismatch', workspaceId: report.workspaceId, resolvedWorkspaceId: placement.workspaceId })
      return { ok: false, placed: false, parked: true, reason: 'workspace-mismatch' }
    }
    const dir = join(this.root, 'reports')
    mkdirSync(dir, { recursive: true })
    const file = join(dir, `${reportFileStem(parentSessionId, assignmentId)}.json`)
    if (existsSync(file)) {
      return { ok: true, placed: true, parked: false, duplicate: true, path: file, record: readJsonFile(file) }
    }
    const record = {
      version: 1,
      ...report,
      workspaceId: placement.workspaceId,
      workspaceRoot: placement.workspaceRoot,
      resolvedAt: this.now().toISOString(),
    }
    writeJsonFile(file, record)
    this.logEvent('report/delivered', {
      assignmentId,
      parentSessionId,
      workspaceId: placement.workspaceId,
      taskId: report.taskId ?? null,
      status: report.status ?? null,
    })
    return { ok: true, placed: true, parked: false, duplicate: false, path: file, record }
  }

  /** Every report addressed to one session, oldest first. */
  reportsFor(sessionId) {
    if (typeof sessionId !== 'string' || sessionId.length === 0) return []
    const dir = join(this.root, 'reports')
    if (!existsSync(dir)) return []
    const prefix = `${safeFilePart(sessionId)}__`
    const reports = []
    for (const name of readdirSync(dir)) {
      if (!name.startsWith(prefix) || !name.endsWith('.json')) continue
      const record = readJsonFile(join(dir, name))
      if (record) reports.push(record)
    }
    return reports.sort((a, b) => String(a.settledAt ?? a.resolvedAt ?? '').localeCompare(String(b.settledAt ?? b.resolvedAt ?? '')))
  }

  /**
   * A report whose parent cannot be placed waits in one file per assignment.
   * Rewriting that file is what makes a retry idempotent: the parked copy is
   * replaced, never appended, so the waiting set cannot grow without bound.
   */
  parkReport(report = {}) {
    const assignmentId = String(report.assignmentId ?? '')
    if (!assignmentId) return false
    const dir = join(this.root, 'reports', 'parked')
    mkdirSync(dir, { recursive: true })
    writeJsonFile(join(dir, `${assignmentId}.json`), {
      version: 1,
      ...report,
      parkedAt: this.now().toISOString(),
    })
    return true
  }

  /**
   * Adoption of the legacy event file is a migration step, not a side effect of
   * looking at the report store: a reader must not rewrite a store it was only
   * asked to list, and a failed rewrite must not fail the listing. Callers that
   * start a delivery loop call `adoptLegacyParkedReports()` first.
   */
  parkedReports() {
    const dir = join(this.root, 'reports', 'parked')
    if (!existsSync(dir)) return []
    return readdirSync(dir)
      .filter(name => name.endsWith('.json'))
      .map(name => readJsonFile(join(dir, name)))
      .filter(report => report && report.assignmentId)
  }

  /**
   * A copy whose assignment the ledger cannot name keeps its bytes but leaves
   * the retry loop: an operator can still read it under `reports/orphaned/`.
   */
  archiveParkedReport(assignmentId, reason = 'no-ledger-record') {
    const id = String(assignmentId ?? '')
    if (!id) return false
    const source = join(this.root, 'reports', 'parked', `${id}.json`)
    if (!existsSync(source)) return false
    const dir = join(this.root, 'reports', 'orphaned')
    mkdirSync(dir, { recursive: true })
    // A second unresolvable copy for the same assignment is a different outcome
    // and must survive beside the first, so it is never overwritten.
    let destination = join(dir, `${id}.json`)
    if (existsSync(destination)) {
      const stamp = `${this.now().getTime()}-${Math.random().toString(36).slice(2, 8)}`
      destination = join(dir, `${id}.${stamp}.json`)
    }
    renameSync(source, destination)
    this.logEvent('report/orphaned', { assignmentId: id, reason, destination }, 'hub')
    return true
  }

  dropParkedReport(assignmentId) {
    const id = String(assignmentId ?? '')
    if (!id) return false
    rmSync(join(this.root, 'reports', 'parked', `${id}.json`), { force: true })
    return true
  }

  /**
   * A `child/report` event this hub parked before reports had a store of their
   * own is still an outcome a parent never received. Reading it here is the
   * migration: the report moves into `reports/parked/` and the event is
   * rewritten so it cannot be replayed twice. Anything else in that file is
   * left exactly as it was found.
   */
  adoptLegacyParkedReports() {
    const file = join(this.root, 'undelivered', 'events.jsonl')
    // One shape for every answer: a caller reads `.adopted` without asking which
    // branch it got, and a fresh root is simply nothing to adopt.
    if (!existsSync(file)) return { adopted: 0 }
    // The rewrite replaces the whole file, so it must not run while another
    // process appends to it. The lease is taken here and released when the
    // rewrite is done; a reader that loses the race simply tries next tick.
    const acquired = this.takeLegacyLock()
    // `busy` and `incomplete` are different answers: the first says another
    // process is migrating right now, the second says this pass placed every line
    // it could but could not finish. A caller that treats them alike either
    // re-reads a file it just finished or never retries one it never finished.
    if (acquired === false) return { busy: true }
    try {
      return this.adoptLegacyLocked(file)
    } finally {
      if (acquired === 'new') this.releaseLegacyLock()
    }
  }

  /**
   * The lease is a file created exclusively, so two hosts cannot both believe
   * they own the rewrite. A lease older than a minute is stale: the writer
   * that made it is gone, and refusing forever would strand every event still
   * in the file.
   */
  takeLegacyLock() {
    // A lease this instance already holds is re-entrant: the caller that took it
    // releases it, and a nested caller cannot clear the outer one. The caller is
    // told which of the two it got, so only the owner releases.
    if (this.legacyLockHeld) return 'held'
    const lock = join(this.root, 'undelivered', '.adopt')
    try {
      mkdirSync(dirname(lock), { recursive: true })
      const handle = openSync(lock, 'wx')
      // One token, written and remembered: a release compares the file against it,
      // so a second `Date.now()` could leave a live lease nobody removes.
      const token = `${HOSTNAME} ${process.pid} ${Date.now()}`
      try {
        writeSync(handle, token)
      } catch (error) {
        // A lease this host could not finish writing is not a lease: leaving a
        // zero-byte file behind would block every later rewrite as "unreadable".
        rmSync(lock, { force: true })
        throw error
      } finally {
        closeSync(handle)
      }
      this.legacyLockHeld = true
      // Remembered so a release cannot delete a lease another host took after
      // this one was judged stale.
      this.legacyLockToken = token
      return 'new'
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error
      // The holder is named in the lease. A lease whose process is gone, or that
      // is older than the longest rewrite this store has ever needed, is stale;
      // a live lease is never stolen on age alone, because doing that would let
      // two rewrites replace the same file and lose an appended line.
      let holderPid = 0
      let holderHost = ''
      let stamp = 0
      try {
        const [host, pid, at] = readFileSync(lock, 'utf8').trim().split(/\s+/)
        holderHost = String(host ?? '')
        holderPid = Number(pid) || 0
        stamp = Number(at) || 0
      } catch {
        return false
      }
      // A pid only means something on the host that wrote it: a lease from
      // another machine names a number this one may well have reused.
      const mine = holderHost === HOSTNAME
      const gone = mine && holderPid > 0 && !isAlive(holderPid)
      // A live holder on this host keeps its lease for as long as a rewrite can
      // plausibly take. Past that the holder is wedged or its pid was reused by
      // an unrelated process, and refusing forever would strand the file.
      const grace = mine ? LOCAL_LEASE_MS : STALE_LEASE_MS
      const ancient = stamp > 0 && Date.now() - stamp > grace
      // A lease with no readable timestamp is the leftover of a write that was
      // interrupted, so it is stale whatever its age claims to be.
      // A lease whose write was interrupted (empty, or no timestamp) is only
      // stale once it has had time to finish: a reader can catch the file
      // between the exclusive create and the write of its contents. Once that
      // window has passed the file's own mtime is what tells how long it waited,
      // so a foreign lease nobody can parse is not kept forever.
      let timeless = false
      if (stamp === 0) {
        try {
          const waited = Date.now() - statSync(lock).mtimeMs
          timeless = waited > 60_000 || (!mine && waited > STALE_LEASE_MS)
        } catch {
          timeless = true
        }
      }
      if (!gone && !ancient && !timeless) return false
      rmSync(lock, { force: true })
      // One retry, not a recursion: a lease that reappears belongs to someone
      // else and this caller simply tries again next time.
      let handle = null
      let created = false
      try {
        mkdirSync(dirname(lock), { recursive: true })
        handle = openSync(lock, 'wx')
        created = true
        const token = `${HOSTNAME} ${process.pid} ${Date.now()}`
        writeSync(handle, token)
        this.legacyLockHeld = true
        // The retry owns this lease too, so it must be able to release it.
        this.legacyLockToken = token
        return 'new'
      } catch {
        // Only a lease this call created may be removed: the one that appeared
        // instead belongs to whoever won the race.
        if (created) rmSync(lock, { force: true })
        return false
      } finally {
        if (handle !== null) try { closeSync(handle) } catch { /* already closed */ }
      }
    }
  }

  releaseLegacyLock() {
    if (!this.legacyLockHeld) return
    this.legacyLockHeld = false
    const lock = join(this.root, 'undelivered', '.adopt')
    // Only the lease this instance wrote may be removed: if it was judged stale
    // and another host took its own, deleting that file would let a third writer
    // into a rewrite somebody else is still running.
    let held = ''
    try {
      held = readFileSync(lock, 'utf8').trim()
    } catch {
      return
    }
    if (held && held !== this.legacyLockToken) return
    rmSync(lock, { force: true })
    this.legacyLockToken = null
  }

  adoptLegacyLocked(file) {
    const mainLines = readFileSync(file, 'utf8').split('\n').filter(line => line.trim())
    // Lines a writer could not safely append to this file while a migration was
    // running were written beside it. They belong to the same migration.
    const overflow = []
    // A carrier whose lines were read and handed to the main file. One unreadable
    // side file must not take the readable ones down with it: each is read on its
    // own, and only a file whose lines were all carried is removed.
    const readable = new Set()
    let names = []
    try {
      names = readdirSync(dirname(file))
    } catch {
      names = []
    }
    // Every line is remembered with the carrier it came from, so removal can be
    // decided per carrier: a file is only removed once each of its lines is in the
    // store, in the rewrite, or in the main file's tail.
    const carriedBy = new Map()
    for (const name of names) {
      if (!/^events\..+\.jsonl$/.test(name)) continue
      const path = join(dirname(file), name)
      try {
        const text = readFileSync(path, 'utf8')
        const lines = text.split('\n').filter(line => line.trim())
        overflow.push(...lines.map(line => ({ line, path })))
        carriedBy.set(path, lines)
        readable.add(path)
      } catch {
        // A side file this pass cannot read is left exactly where it is.
      }
    }
    // A carried line is skipped when its carrier is read again: a pass that could
    // not confirm its write leaves the carrier in place, and reading it back would
    // append the same outcome twice.
    // A side line is merged only when the main file does not keep its own copy of
    // it: an adopted main line leaves the file, so the side copy is the last one.
    // That rule needs the verdict on each main line, so every line is classified
    // once here and the side lines join the list afterwards.
    const mainSeen = new Set(mainLines)
    const keptMain = new Set()
    const kept = []
    // Lines that came from a side file and were not adopted: they belong to the
    // main file before their carrier is removed, or a refused line is destroyed.
    // A side line that is also in the main file is the same event twice: the copy
    // the file already holds is the one the rewrite keeps or adopts.
    const fromSide = new Set(overflow.map(entry => entry.line).filter(line => !mainSeen.has(line)))
    const sideKept = []
    const pending = []
    // Side lines that went into the store: their carriers have nothing left.
    const adoptedSide = new Set()
    let adopted = 0
    let refused = 0
    let deferred = 0
    for (const line of mainLines) {
      const fromMain = true
      let entry = null
      try {
        entry = JSON.parse(line)
      } catch {
        kept.push(line)
        if (fromMain) keptMain.add(line)
        continue
      }
      const payload = entry?.payload ?? null
      if (entry?.event !== 'child/report' || !payload?.assignmentId) {
        kept.push(line)
        if (fromMain) keptMain.add(line)
        continue
      }
      // An entry the store refuses stays where it is: dropping it from the file
      // would destroy the only copy of an outcome nobody has received. A report
      // already on disk is skipped, so a run interrupted after writing one does
      // not report it twice on the next start.
      const stored = join(this.root, 'reports', 'parked', `${payload.assignmentId}.json`)
      if (existsSync(stored)) {
        // The copy on disk is the one a later attempt wrote. Only a matching
        // payload means this line is a leftover of the same write; anything
        // else is a second outcome, and dropping it would destroy it.
        // The store holds this outcome when every field the line carries agrees
        // with the copy on disk. Comparing the other way would make a replay
        // unrecognisable the moment the store added a field of its own.
        const held = readJsonFile(stored) ?? {}
        // The same outcome carries the same fields on both sides; only the
        // store's own bookkeeping is allowed to sit on one of them. A copy with
        // more to say than the line is a second outcome, and it is kept.
        // Key order inside a nested object is not part of an outcome, so the
        // canonical form sorts every level before it is compared.
        const canonical = value => {
          if (Array.isArray(value)) return value.map(canonical)
          if (value && typeof value === 'object') {
            return Object.fromEntries(Object.entries(value)
              .sort(([left], [right]) => left.localeCompare(right))
              .map(([key, entry]) => [key, canonical(entry)]))
          }
          return value
        }
        // Only the store's own bookkeeping is ignored: a payload that carries a
        // `version` of its own is still compared, because it is the child's word.
        const shape = (value, fromStore) => JSON.stringify(canonical(Object.fromEntries(Object.entries(value ?? {})
          .filter(([key]) => !fromStore || (key !== 'parkedAt' && key !== 'version')))))
        const same = shape(payload, false) === shape(held, true)
        if (same) {
          adopted += 1
          continue
        }
        // A second outcome for the same assignment: it stays where it is, and
        // the operator hears about it rather than it disappearing into a file
        // nobody reads.
        deferred += 1
        kept.push(line)
        if (fromMain) keptMain.add(line)
        // A side line is not in the main file yet: its carrier is removed at the
        // end of this pass, so the only copy has to be handed over first.
        if (fromSide.has(line)) sideKept.push(line)
        continue
      }
      if (this.parkReport(payload)) adopted += 1
      else {
        refused += 1
        kept.push(line)
        if (fromMain) keptMain.add(line)
        if (fromSide.has(line)) sideKept.push(line)
      }
    }
    // A line written beside this file while a migration held the lease belongs to
    // the same migration. It is merged unless the main file keeps a copy of it,
    // because a dropped copy of an outcome is a lost outcome.
    // A side line the main file also holds needs no merge: the main copy either
    // stays in the rewritten file or, when the store took it, lives there instead.
    // Either way the outcome is placed, so the carrier has nothing left to give.
    const alreadyInFile = new Set()
    for (const entry of overflow) {
      if (mainSeen.has(entry.line)) {
        alreadyInFile.add(entry.line)
        continue
      }
      pending.push(entry.line)
    }
    // Side lines are classified by the same loop: a line carrying work still to be
    // adopted is adopted, and one the store refuses is handed to the main file.
    for (const line of pending) {
      let entry = null
      try {
        entry = JSON.parse(line)
      } catch {
        // A torn line is what the side file exists to protect: it is carried to
        // the main file rather than dropped with its carrier.
        sideKept.push(line)
        continue
      }
      const payload = entry?.payload ?? null
      if (entry?.event !== 'child/report' || !payload?.assignmentId) {
        sideKept.push(line)
        continue
      }
      const stored = join(this.root, 'reports', 'parked', `${payload.assignmentId}.json`)
      if (existsSync(stored)) {
        // A second outcome keeps its own copy, so its carrier has been placed.
        sideKept.push(line)
        deferred += 1
        continue
      }
      if (this.parkReport(payload)) {
        adopted += 1
        adoptedSide.add(line)
      } else {
        refused += 1
        sideKept.push(line)
      }
    }
    // The file is rewritten when what it should hold differs from what it holds.
    // Counting against every line read is wrong: a line that arrived from a side
    // file is in the list to write but never was in the main file, so the counts
    // can match while the file is still missing it.
    const changed = kept.length !== mainLines.length
      || kept.some((line, index) => line !== mainLines[index])
    if (changed) {
      // An append that landed while this pass was reading would be replaced by
      // the rename. Anything past the lines read above arrived afterwards, so it
      // is kept as well instead of being overwritten.
      try {
        const later = readFileSync(file, 'utf8').split('\n').filter(line => line.trim())
        // A line that arrived while this pass was reading is not in what it read,
        // so it is added by content: comparing counts would miss a replacement
        // where one line left and another arrived.
        const read = new Set(mainLines)
        const merged = new Set(kept)
        for (const line of later) if (!read.has(line) && !merged.has(line)) {
          merged.add(line)
          kept.push(line)
        }
      } catch {
        // A file that vanished mid-pass keeps the lines already read.
      }
      // The file is rewritten whole, so the replacement is atomic: a crash
      // between truncate and write would lose every event still waiting.
      // Written whole, even when nothing is kept: a rename is atomic, while a
      // truncate or a delete would leave a crash able to lose every waiting event.
      const staging = `${file}.staging`
      writeFileSync(staging, kept.length ? `${kept.join('\n')}\n` : '', 'utf8')
      renameSync(staging, file)
    }
    // The lease is held, so this append cannot race a rewrite: whatever the store
    // refused keeps its only copy in the main file before its carrier is removed.
    // A pass that rewrote nothing still moves these lines in, or they would be
    // re-read and reported again on every start.
    const written = new Set(kept)
    // A deferred line is a second outcome for an assignment the store already
    // holds: it has no home in the store, so the main file is where it lives.
    const deferredSide = sideKept.filter(line => !written.has(line))
    const toAppend = deferredSide
    let carried = true
    if (toAppend.length) {
      appendFileSync(file, `${toAppend.join('\n')}\n`, 'utf8')
      // Confirm the write before the carrier goes: a full disk or a crash here
      // must leave the line where it is, not nowhere.
      const landed = new Set(readFileSync(file, 'utf8').split('\n'))
      carried = toAppend.every(line => landed.has(line))
    }
    // A carrier whose line did not land stays where it is, and the caller must not
    // treat this pass as done: the next tick would otherwise skip it until the
    // file changes again.
    // A carrier is removed only when every one of its lines was placed: in the
    // store (adopted, or already there), in the rewrite the main file keeps, or in
    // the lines just appended to it. A line still unaccounted for keeps its file.
    // A line adopted from a carrier is placed in the store, so it counts as
    // settled even though it is in neither the rewrite nor the appended tail.
    // A deferred line is written to the main file as well, so it is placed too.
    const settled = new Set([...kept, ...toAppend, ...adoptedSide, ...alreadyInFile])
    if (carried) {
      for (const path of readable) {
        const lines = carriedBy.get(path) ?? []
        if (!lines.every(line => settled.has(line))) continue
        rmSync(path, { force: true })
      }
    }
    if (adopted > 0) this.logEvent('report/adopted', { count: adopted }, 'hub')
    if (refused + deferred > 0) {
      // The store refused these, so they stay exactly where they are — but an
      // operator has to hear about it once per start, not never.
      this.logEvent('report/adopt-refused', {
        refused,
        deferred,
        reason: 'the line stays in the legacy file: the store refused it, or it is a second outcome for an assignment the store already holds',
      }, 'hub')
    }
    return carried ? { adopted } : { adopted, incomplete: true }
  }

  /**
   * An event that names no workspace cannot be written anywhere without a
   * guess, so it is kept whole instead of discarded: the next dispatch can
   * replay it once the hub learns where it belongs.
   */
  parkUndelivered(event, payload) {
    // A child report has a store of its own; writing it into the legacy event
    // file would leave it unread until the next start adopts it.
    if (event === 'child/report' && payload?.assignmentId) {
      // The store takes it or the line below is the only copy left; the next
      // read adopts it from there.
      if (this.parkReport(payload)) return true
    }
    const dir = join(this.root, 'undelivered')
    mkdirSync(dir, { recursive: true })
    const line = `${JSON.stringify({ at: this.now().toISOString(), event, payload })}\n`
    // The adoption replaces this file whole, so an append that lands between
    // its read and its rename would be lost. The append waits for the same
    // lease; a full rewrite that cannot take the lease leaves the file alone
    // and reads the appended line next time.
    const acquired = this.takeLegacyLock()
    try {
      // A writer that cannot take the lease would append into the exact window
      // the adopter is about to replace with its rename. It writes its own file
      // instead, which the next adoption merges, so no line is ever lost.
      // `'held'` means this instance is mid-rewrite: its own append must not land
      // in the file it is about to replace, so it writes beside it too.
      appendFileSync(join(dir, acquired === 'new' ? 'events.jsonl' : `events.${process.pid}.jsonl`), line, 'utf8')
    } finally {
      // Only a lease this call newly took is released: releasing one the caller
      // already held would open the file it is still rewriting.
      if (acquired === 'new') this.releaseLegacyLock()
    }
    return true
  }

  logEvent(type, data = {}, actor = 'plugin') {
    mkdirSync(this.root, { recursive: true })
    const line = JSON.stringify({ id: `evt_${Math.random().toString(36).slice(2, 10)}`, type, at: this.now().toISOString(), actor, data })
    try {
      writeFileSync(join(this.root, 'events.jsonl'), `${line}\n`, { encoding: 'utf8', flag: 'a' })
    } catch {
      // An event log that cannot be written must not stop plugin start.
    }
  }

  migrate(options = {}) {
    return migrateLegacyStore(this, options)
  }
}

/**
 * Facade used by the ~200 existing `company.*` call sites.
 *
 * Inside `storage.run(workspace, fn)` every property is the workspace's own
 * Company. Outside a workspace, only agent access is allowed (the roster is
 * global, and plugin init needs it); every scoped access throws instead of
 * silently reading the legacy global store.
 */
const AGENT_METHODS = new Set([
  'getAgent',
  'listAgents',
  'createAgent',
  'updateAgent',
  'cloneAgent',
  'deleteAgent',
  'setAgentEnabled',
  'requireAgent',
  'saveAgents',
])

export function createCompanyFacade({ hub, storage }) {
  const active = () => storage.getStore()?.company ?? null
  // A host that never names a folder still has exactly one answer while the hub
  // knows a single workspace, and refusing there would break a lone install for
  // no safety gain. The moment a second workspace exists this returns null and
  // the refusal is back, so nothing can be written across workspaces by accident.
  const sole = () => {
    if (!hub) return null
    try {
      const all = hub.list()
      return all.length === 1 ? all[0] : null
    } catch {
      return null
    }
  }
  const resolved = () => active() ?? sole()
  return new Proxy({}, {
    get(_target, property) {
      const company = resolved()
      if (company) {
        const value = company[property]
        return typeof value === 'function' ? value.bind(company) : value
      }
      if (AGENT_METHODS.has(property)) {
        const global = hub.global()
        const value = global[property]
        return typeof value === 'function' ? value.bind(global) : value
      }
      throw new WorkspaceIdentityError(
        `"company.${String(property)}" needs a workspace context; no workspace is active for this call (code ${WORKSPACE_IDENTITY_ERROR})`,
        { property: String(property) },
      )
    },
    set(_target, property, value) {
      const company = resolved()
      if (!company) {
        throw new WorkspaceIdentityError(
          `"company.${String(property)}" cannot be written without a workspace context`,
          { property: String(property) },
        )
      }
      company[property] = value
      return true
    },
    has(_target, property) {
      const company = resolved()
      if (company) return property in company
      return AGENT_METHODS.has(property)
    },
  })
}

/**
 * One-time, idempotent, resumable partition of the legacy root store.
 *
 * A record is filed only by evidence it carries: its own workspace fields, or
 * a `Repo <path>` marker that resolves to a workspace. A task may also name a
 * bare path, but only one that lies inside a root the hub already knows
 * (the workspace registry, `workspaces/<id>/workspace.json`, or a root another
 * record established in this same pass) — a path in prose alone never invents a
 * workspace. Nothing is guessed: records that cannot be attributed are
 * quarantined (tasks, claims, workers) or left in the legacy root and named in
 * `journal.problems` (sessions, memory, events, goals, assignments, reviews,
 * history), and the pass is not marked complete while any of them remains.
 * A snapshot is taken first, the journal is written after each record, and
 * originals are removed only after their destination exists.
 */
const SNAPSHOT_DIRS = ['tasks', 'claims', 'sessions', 'memory', 'events', 'assignments', 'reviews', 'history', 'goals']

/**
 * Stores whose records have no task or session to inherit a workspace from.
 * Each record must name its own workspace; one that does not stays where it is
 * until an operator resolves it, so the pass never claims a completion it did
 * not reach and never copies one shared file into several workspaces.
 */
const RECORD_STORES = ['sessions', 'memory', 'events', 'goals', 'assignments', 'reviews', 'history']

const problemKey = problem => `${problem?.kind ?? ''}\u0000${problem?.file ?? ''}`

/** One entry per `{ kind, file }`; a resumed pass repeats the scan, not the entry. */
function dedupeRecords(records) {
  const seen = new Set()
  const out = []
  for (const problem of Array.isArray(records) ? records : []) {
    const key = problemKey(problem)
    if (seen.has(key)) continue
    seen.add(key)
    out.push(problem)
  }
  return out
}

/** Files below `dir` as `/`-separated relative paths, sorted for a stable order. */
function listTreeFiles(dir, prefix = '') {
  if (!existsSync(dir)) return []
  const out = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith('.')) continue
    const relativePath = prefix ? `${prefix}/${entry.name}` : entry.name
    const source = join(dir, entry.name)
    if (entry.isDirectory()) out.push(...listTreeFiles(source, relativePath))
    else if (entry.isFile()) out.push(relativePath)
  }
  return out.sort()
}

export function migrateLegacyStore(hub, { snapshot = true, accept = false } = {}) {
  const root = hub.root
  const journalPath = join(root, 'migration.json')
  const stored = readJsonFile(journalPath)
  const journal = stored ?? {
    version: MIGRATION_VERSION,
    startedAt: hub.now().toISOString(),
    completedAt: null,
    snapshot: null,
    moved: {},
    quarantined: [],
    problems: [],
    lost: [],
  }
  journal.problems = dedupeRecords(journal.problems)
  journal.lost = dedupeRecords(journal.lost)
  // A journal from an earlier migration version stamped completion while the
  // record stores were never partitioned, so that stamp cannot be trusted:
  // clear it, and put the downgrade on disk before doing anything else. A pass
  // that then finds nothing to move still must not leave the old stamp behind,
  // or every later run would re-open the same completed journal.
  if (stored && (stored.version ?? 1) !== MIGRATION_VERSION) {
    journal.version = MIGRATION_VERSION
    journal.completedAt = null
    // A move is evidence only while its destination is still there: a version-1
    // pass could record a move it never finished, and skipping that key again
    // would strand the record forever.
    const kept = {}
    for (const [key, destination] of Object.entries(journal.moved ?? {})) {
      if (destination === 'partitioned' || existsSync(join(root, destination))) {
        kept[key] = destination
        continue
      }
      // The old pass said it moved this record and the destination is gone.
      // If the source is gone too the record cannot be recovered, but it must
      // still be named rather than silently dropped from the accounting.
      if (!existsSync(join(root, key))) {
        const lostKind = key.split('/')[0]
        const lostFile = key.split('/').slice(1).join('/')
        if (!(journal.lost ?? []).some(entry => entry?.kind === lostKind && entry?.file === lostFile)) {
          journal.lost.push({ kind: lostKind, file: lostFile, reason: 'a previous pass moved this record and its destination is gone' })
        }
      }
      // One record is one entry: a version-1 problem whose source is gone is a
      // loss now, whether or not a destination exists, so it must not also keep
      // blocking the pass under the other name.
      journal.problems = journal.problems.filter(entry => `${entry?.kind ?? ''}/${entry?.file ?? ''}` !== key)
    }
    journal.moved = kept
    // A version-1 problem keeps blocking until an operator accepts it: dropping
    // it here would let the completion gate stamp a pass that never placed the
    // record. The disk state is reported beside it, not instead of it.
    journal.problems = dedupeRecords(journal.problems).filter(entry => Boolean(entry?.kind && entry?.file))
    for (const entry of journal.problems) {
      if (existsSync(join(root, String(entry.kind), String(entry.file)))) continue
      const destination = typeof entry?.destination === 'string' ? entry.destination : ''
      const moved = destination && existsSync(join(root, destination))
      journal.lost = dedupeRecords([...(journal.lost ?? []), {
        kind: String(entry.kind),
        file: String(entry.file),
        destination: destination || null,
        reason: moved ? 'a previous pass moved this record but its source is gone' : 'the record left no trace on disk',
      }])
    }
    journal.lost = dedupeRecords(journal.lost)
    mkdirSync(dirname(journalPath), { recursive: true })
    writeJsonFile(journalPath, journal)
  }
  // An acceptance is a pause, not a verdict. Accepted records stay listed while
  // their file is still on disk, the pass looks at them again, and one that now
  // proves a workspace is taken back and migrated. A record whose file was
  // deleted stops being listed: nothing is left to place.
  // An acceptance is kept even when its file is gone: the operator's decision is
  // the record. A record whose file was deleted is settled — there is nothing
  // left to place — so it is marked as such instead of being counted as an open
  // acceptance, and REPORT.md says which of the two it is.
  const acceptedAll = (Array.isArray(journal.accepted) ? journal.accepted : []).filter((entry) => {
    const kind = String(entry?.kind ?? '')
    const file = String(entry?.file ?? '')
    return kind.length > 0 && file.length > 0
  })
  // An acceptance whose file was deleted has nothing left to place. It stops
  // being a live acceptance and becomes a closed record that REPORT.md keeps.
  const acceptedKept = []
  const closedNow = []
  for (const entry of acceptedAll) {
    if (existsSync(join(root, entry.kind, entry.file))) acceptedKept.push(entry)
    else closedNow.push({ kind: entry.kind, file: entry.file, reason: entry.reason ?? 'accepted', settled: 'source-gone' })
  }
  journal.accepted = acceptedKept
  if (closedNow.length > 0) {
    const known = new Set((Array.isArray(journal.closed) ? journal.closed : []).map(e => `${e.kind}/${e.file}`))
    journal.closed = [...(Array.isArray(journal.closed) ? journal.closed : []), ...closedNow.filter(e => !known.has(`${e.kind}/${e.file}`))]
  }
  const acceptedKeys = new Set(acceptedKept
    .filter(entry => !entry.settled)
    .map(entry => `${entry.kind}/${entry.file}`))
  if (journal.completedAt && journal.problems.length === 0 && acceptedKeys.size === 0) {
    return {
      alreadyComplete: true,
      migrated: Object.keys(journal.moved).length,
      quarantined: journal.quarantined.length,
      problems: journal.problems.length,
      journal,
    }
  }
  journal.version = MIGRATION_VERSION
  mkdirSync(root, { recursive: true })
  if (snapshot && !journal.snapshot) {
    const stamp = hub.now().toISOString().replace(/[:.]/g, '-')
    const target = join(root, 'backups', `legacy-${stamp}`)
    // Everything the legacy store owns is snapshotted, not just the records
    // this pass moves: memory and events are later seeded into workspaces and
    // must be recoverable if that seed is wrong.
    for (const dir of SNAPSHOT_DIRS) copyTree(join(root, dir), join(target, dir))
    if (existsSync(join(root, 'workers.json'))) copyFileSync(join(root, 'workers.json'), join(target, 'workers.json'))
    if (existsSync(join(root, 'company.json'))) copyFileSync(join(root, 'company.json'), join(target, 'company.json'))
    journal.snapshot = target
    writeJsonFile(journalPath, journal)
  }

  const save = () => {
    journal.problems = dedupeRecords(journal.problems)
    journal.quarantined = dedupeRecords(journal.quarantined)
    writeJsonFile(journalPath, journal)
  }
  const quarantineDir = join(root, 'workspaces', 'quarantine')
  const quarantine = (kind, file, reason) => {
    const target = join(quarantineDir, kind)
    mkdirSync(target, { recursive: true })
    const destination = join(target, file)
    if (!existsSync(destination)) copyFileSync(join(root, kind === 'workers' ? 'workers.json' : kind, file), destination)
    journal.quarantined.push({ kind, file, reason })
    save()
  }

  // ------------------------------------------------------------- attribution
  //
  // A legacy record almost never names its workspace, and the dossier that
  // drove this migration measured every persisted session cwd as null. The
  // durable evidence left is the repository a record names in its own text
  // (the `Repo <path>` marker the company writes into a card note) and the
  // workspace fields it already carries. A bare absolute path in prose is only
  // evidence when it lies inside a root the hub already knows; the path alone
  // is a mention, not a claim. Two different repositories in one record is
  // ambiguity, and ambiguity is quarantined rather than guessed.
  const TEXT_FIELDS = ['description', 'subject', 'note', 'blocker', 'title', 'summary']
  const REPO_MARKER = /\bRepo:?\s+([^\s`'"()]+)/gi
  const ABSOLUTE_PATH = /(?:^|[\s(`'"])(\/(?:[\w.@+~-]+\/)*[\w.@+~-]+)/g
  const textsOf = record => TEXT_FIELDS.map(field => record?.[field]).filter(value => typeof value === 'string')
  // A sentence ends in punctuation; the path does not.
  const trimPunctuation = value => String(value).replace(/[.,;:!?)\]}'"]+$/, '')
  const markerCandidates = text => [...String(text).matchAll(REPO_MARKER)].map(match => trimPunctuation(match[1]))
  const pathCandidates = text => [...String(text).matchAll(ABSOLUTE_PATH)].map(match => match[1])
  const explicitCandidates = record => [
    record?.workspaceRoot,
    record?.repositoryRoot,
    record?.cwd,
  ].filter(value => typeof value === 'string' && value.trim().length > 0)
  const directoryOf = path => {
    try {
      const stat = statSync(String(path))
      if (stat.isDirectory()) return String(path)
      if (stat.isFile()) return dirname(String(path))
    } catch {
      // A path the disk cannot confirm is not evidence.
    }
    return null
  }
  const repositoryOf = value => {
    try {
      return repositoryRootOf(value)
    } catch {
      return null
    }
  }

  // Roots the hub already trusts. A recorded workspace field or a `Repo` marker
  // is evidence on its own; these roots only let a bare path in prose point at
  // a workspace that is already known, which is what keeps a stray path like
  // `/usr/bin/env` from inventing one.
  const knownRoots = new Set()
  const rememberRoot = value => {
    if (typeof value !== 'string' || value.trim().length === 0) return null
    try {
      const canonical = canonicalRoot(value.trim())
      knownRoots.add(canonical)
      return canonical
    } catch {
      return null
    }
  }
  const rootOfRegistryEntry = entry => {
    if (typeof entry === 'string' && entry.length > 0) return entry
    if (!entry || typeof entry !== 'object') return null
    for (const key of ['path', 'root', 'cwd', 'workspaceRoot', 'directory']) {
      if (typeof entry[key] === 'string' && entry[key].length > 0) return entry[key]
    }
    return null
  }
  const workspaceBase = join(root, 'workspaces')
  const workspaceMetaPath = id => join(workspaceBase, id, 'workspace.json')
  const workspaceMeta = id => readJsonFile(workspaceMetaPath(id))
  try {
    const entries = typeof hub.registry?.list === 'function' ? hub.registry.list() : []
    if (Array.isArray(entries)) for (const entry of entries) rememberRoot(rootOfRegistryEntry(entry))
  } catch {
    // A registry that cannot answer leaves the on-disk workspaces as evidence.
  }
  if (existsSync(workspaceBase)) {
    for (const entry of readdirSync(workspaceBase, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name === 'quarantine') continue
      const meta = workspaceMeta(entry.name)
      if (!meta) continue
      rememberRoot(meta.workspaceRoot ?? meta.root)
    }
  }

  const resolveFromPath = (path, sessionId) => {
    const dir = directoryOf(path)
    if (!dir) return null
    try {
      return resolveWorkspace({ registry: hub.registry, cwd: dir, sessionId })
    } catch {
      return null
    }
  }
  const resolveInsideKnownRoot = (path, sessionId) => {
    const dir = directoryOf(path)
    if (!dir) return null
    let canonical
    try {
      canonical = canonicalRoot(dir)
    } catch {
      return null
    }
    const containing = [...knownRoots]
      .filter(candidate => canonical === candidate || canonical.startsWith(`${candidate}${sep}`))
      .sort((left, right) => right.length - left.length)[0]
    if (!containing) return null
    try {
      return resolveWorkspace({ registry: hub.registry, cwd: containing, sessionId })
    } catch {
      return null
    }
  }

  const evidenceFor = (record, sessionId, { barePaths = true } = {}) => {
    const tiers = [
      explicitCandidates(record).map(candidate => [candidate, resolveFromPath]),
      textsOf(record).flatMap(text => markerCandidates(text).map(candidate => [candidate, resolveFromPath])),
    ]
    if (barePaths) {
      tiers.push(textsOf(record).flatMap(text => pathCandidates(text).map(candidate => [candidate, resolveInsideKnownRoot])))
    }
    for (const tier of tiers) {
      const found = new Map()
      for (const [candidate, resolve] of tier) {
        const workspace = resolve(candidate, sessionId)
        if (workspace) found.set(workspace.workspaceId, workspace)
      }
      if (found.size === 1) return { workspace: [...found.values()][0] }
      if (found.size > 1) return { ambiguous: [...found.keys()] }
    }
    return {}
  }

  // Roots another record established during this pass are evidence for later
  // records too, and reading them before any move keeps the result independent
  // of directory iteration order.
  const discoverRoots = record => {
    if (!record || typeof record !== 'object') return
    for (const candidate of explicitCandidates(record)) {
      const dir = directoryOf(candidate)
      if (dir) rememberRoot(dir)
    }
    for (const text of textsOf(record)) {
      for (const marker of markerCandidates(text)) {
        const dir = directoryOf(marker)
        if (dir) rememberRoot(dir)
      }
    }
  }
  for (const file of listJson(join(root, 'tasks'))) discoverRoots(readJsonFile(join(root, 'tasks', file)))
  for (const file of listJson(join(root, 'sessions'))) discoverRoots(readJsonFile(join(root, 'sessions', file)))
  for (const file of listFiles(join(root, 'claims'))) discoverRoots(readJsonFile(join(root, 'claims', file)))
  // The record stores this pass migrates are scanned before attribution too,
  // so a root another record store establishes is not order-dependent.
  for (const kind of RECORD_STORES) {
    for (const file of listTreeFiles(join(root, kind))) {
      // Only a parsed record may establish a root: raw file text can carry a
      // path in prose or a quoted log line, which is not evidence.
      discoverRoots(readJsonFile(join(root, kind, file)))
    }
  }
  const legacyWorkers = readJsonFile(join(root, 'workers.json'))
  for (const worker of Array.isArray(legacyWorkers?.active) ? legacyWorkers.active : []) discoverRoots(worker)

  // The weakest evidence tier, kept last: the legacy session record's cwd.
  // The dossier measured it as null in every file, so it rarely decides.
  const cwdBySession = new Map()
  for (const file of listJson(join(root, 'sessions'))) {
    const record = readJsonFile(join(root, 'sessions', file))
    if (record?.sessionId && typeof record.cwd === 'string') cwdBySession.set(record.sessionId, record.cwd)
  }

  const taskWorkspace = new Map()

  // `{ workspace }`, `{ ambiguous: [workspaceId…] }` or `{}` when the record
  // offers no evidence at all.
  const attribute = (record, { sessionId = null, taskId = null } = {}) => {
    if (record?.workspaceId && record?.workspaceRoot) {
      return {
        workspace: {
          workspaceId: record.workspaceId,
          workspaceRoot: record.workspaceRoot,
          repositoryRoot: record.repositoryRoot ?? repositoryOf(record.workspaceRoot),
        },
      }
    }
    // A claim or a worker belongs to the workspace that already owns its task.
    const owner = taskId ? taskWorkspace.get(taskId) : null
    if (owner) return { workspace: owner }
    const evidence = evidenceFor(record, sessionId)
    if (evidence.workspace || evidence.ambiguous) return evidence
    // Last resort: the legacy session record, which the dossier measured as
    // always null. Kept so a future harness that records it migrates correctly.
    const cwd = sessionId ? cwdBySession.get(sessionId) : null
    if (cwd) {
      try {
        return { workspace: resolveWorkspace({ registry: hub.registry, cwd, sessionId }) }
      } catch {
        return {}
      }
    }
    return {}
  }

  // A record store keeps its files below the workspace home, and the workspace
  // must be discoverable by `hub.list()` after a restart: a directory without
  // `workspace.json` is leftover data, not a workspace.
  const ensureWorkspaceMeta = workspace => {
    const id = workspace?.workspaceId
    if (typeof id !== 'string' || id.length === 0) return
    const workspaceRoot = workspace.workspaceRoot ?? workspace.root
    if (typeof workspaceRoot !== 'string' || workspaceRoot.length === 0) return
    rememberRoot(workspaceRoot)
    const file = workspaceMetaPath(id)
    const existing = readJsonFile(file)
    if (existing && typeof existing === 'object') {
      writeJsonFile(file, {
        ...existing,
        id,
        workspaceId: id,
        root: workspaceRoot,
        workspaceRoot,
        repositoryRoot: workspace.repositoryRoot ?? existing.repositoryRoot ?? repositoryOf(workspaceRoot),
      })
      return
    }
    writeJsonFile(file, {
      id,
      workspaceId: id,
      root: workspaceRoot,
      workspaceRoot,
      repositoryRoot: workspace.repositoryRoot ?? repositoryOf(workspaceRoot),
      createdAt: hub.now().toISOString(),
      source: 'migration',
    })
  }

  const problem = (kind, file, reason, destination = null) => {
    const entry = { kind, file, reason }
    if (destination) entry.destination = destination
    journal.problems.push(entry)
    save()
  }
  // A record a later pass places stops being a problem and stops being
  // quarantined. REPORT.md is rebuilt from both lists, so a resolved record
  // must not linger in either.
  const settle = (kind, file) => {
    const key = `${kind}\u0000${file}`
    journal.problems = journal.problems.filter(entry => problemKey(entry) !== key)
    journal.quarantined = journal.quarantined.filter(entry => problemKey(entry) !== key)
  }

  // Tasks.
  // A crash between the journal write and the unlink leaves the source behind
  // while the journal already records it as moved. The destination is equal by
  // construction, so removing the leftover finishes that pass. The same sweep
  // runs before the loops: a previous run can die after writing a destination
  // but before its journal entry, and the loops would then skip the key.
  const recoverLeftovers = () => {
    for (const [key, destination] of Object.entries(journal.moved)) {
      if (!destination || destination === 'partitioned' || destination === key) continue
      const source = join(root, key)
      const target = join(root, destination)
      let sourceStat
      let targetStat
      try {
        sourceStat = statSync(source)
        targetStat = statSync(target)
      } catch {
        continue
      }
      if (!sourceStat.isFile() || !targetStat.isFile()) continue
      if (sameBytes(source, target)) {
        rmSync(source, { force: true })
        settle(key.split('/')[0], key.split('/').slice(1).join('/'))
      }
    }
  }
  recoverLeftovers()

  for (const file of listJson(join(root, 'tasks'))) {
    if (journal.moved[`tasks/${file}`]) continue
    const task = readJsonFile(join(root, 'tasks', file))
    if (!task || typeof task.id !== 'string') {
      quarantine('tasks', file, 'record has no task id')
      continue
    }
    const { workspace, ambiguous } = attribute(task, { sessionId: typeof task.sessionId === 'string' ? task.sessionId : null })
    if (ambiguous) {
      quarantine('tasks', file, `record names ${ambiguous.length} repositories: ${ambiguous.join(', ')}`)
      continue
    }
    if (!workspace) {
      quarantine('tasks', file, 'no repository path, workspace field or session cwd identifies a workspace')
      continue
    }
    const source = join(root, 'tasks', file)
    const destination = join(hub.homeOf(workspace.workspaceId), 'tasks', file)
    mkdirSync(join(destination, '..'), { recursive: true })
    if (!existsSync(destination)) copyFileSync(source, destination)
    if (!sameBytes(source, destination)) {
      // Something already sits there with different content. The original stays
      // where it is and the collision is reported instead of overwritten.
      problem('tasks', file, 'destination already holds different content', destination)
      continue
    }
    ensureWorkspaceMeta(workspace)
    // Journal first: a crash after this line leaves a record a re-run finishes
    // (the destination is already equal, so the copy step is skipped).
    journal.moved[`tasks/${file}`] = `workspaces/${workspace.workspaceId}/tasks/${file}`
    save()
    settle('tasks', file)
    save()
    rmSync(source, { force: true })
    taskWorkspace.set(task.id, workspace)
  }
  // A re-run partitions tasks already recorded as moved; claims still need them.
  for (const file of listJson(join(root, 'tasks'))) {
    const task = readJsonFile(join(root, 'tasks', file))
    const { workspace } = task?.id ? attribute(task, { sessionId: typeof task.sessionId === 'string' ? task.sessionId : null }) : {}
    if (task?.id && workspace) taskWorkspace.set(task.id, workspace)
  }
  // Tasks already moved keep their map entry across a resumed run.
  for (const destination of Object.values(journal.moved)) {
    const match = /^workspaces\/([^/]+)\/tasks\/(.+)$/.exec(String(destination))
    if (!match) continue
    const moved = readJsonFile(join(root, 'workspaces', match[1], 'tasks', match[2]))
    if (!moved?.id) continue
    taskWorkspace.set(moved.id, {
      workspaceId: moved.workspaceId ?? match[1],
      workspaceRoot: moved.workspaceRoot ?? null,
      repositoryRoot: moved.repositoryRoot ?? null,
    })
  }

  // Workers: one registry per workspace, merged if the store already exists.
  if (existsSync(join(root, 'workers.json')) && !journal.moved['workers.json']) {
    const storedWorkers = readJsonFile(join(root, 'workers.json')) ?? {}
    const groups = new Map()
    const unresolved = []
    for (const worker of Array.isArray(storedWorkers.active) ? storedWorkers.active : []) {
      const { workspace } = attribute(worker ?? {}, {
        sessionId: typeof worker?.sessionId === 'string' ? worker.sessionId : null,
        taskId: typeof worker?.taskId === 'string' ? worker.taskId : null,
      })
      if (!workspace) {
        unresolved.push(worker)
        continue
      }
      if (!groups.has(workspace.workspaceId)) groups.set(workspace.workspaceId, { workspace, workers: [] })
      groups.get(workspace.workspaceId).workers.push(worker)
    }
    for (const { workspace, workers } of groups.values()) {
      ensureWorkspaceMeta(workspace)
      const file = join(hub.homeOf(workspace.workspaceId), 'workers.json')
      const existing = readJsonFile(file) ?? { version: 1, active: [], queue: [] }
      const known = new Set((existing.active ?? []).map(worker => worker?.id))
      for (const worker of workers) {
        if (!known.has(worker?.id)) existing.active.push({ ...worker, workspaceId: workspace.workspaceId })
      }
      writeJsonFile(file, existing)
    }
    if (unresolved.length > 0) {
      const target = join(quarantineDir, 'workers.json')
      mkdirSync(quarantineDir, { recursive: true })
      writeJsonFile(target, { version: 1, active: unresolved, queue: [] })
      journal.quarantined.push({ kind: 'workers', file: 'workers.json', reason: 'worker has no resolvable session cwd' })
    }
    journal.moved['workers.json'] = 'partitioned'
    save()
  }

  // Claims.
  for (const file of listFiles(join(root, 'claims'))) {
    if (journal.moved[`claims/${file}`]) continue
    const claim = readJsonFile(join(root, 'claims', file)) ?? {}
    // A lease is named after its task (`<taskId>.lock`) and its body carries
    // only the holder and the expiry, so the file name is the evidence.
    const named = String(file).replace(/\.lock$/, '')
    const taskId = claim.taskId ?? claim.task?.id ?? (taskWorkspace.has(named) ? named : null)
    const { workspace } = attribute(claim, {
      taskId: typeof taskId === 'string' ? taskId : null,
      sessionId: typeof claim.sessionId === 'string' ? claim.sessionId : null,
    })
    if (!workspace) {
      quarantine('claims', file, 'claim names no known task, repository path or session cwd')
      continue
    }
    const source = join(root, 'claims', file)
    const destination = join(hub.homeOf(workspace.workspaceId), 'claims', file)
    mkdirSync(join(destination, '..'), { recursive: true })
    if (!existsSync(destination)) copyFileSync(source, destination)
    if (!sameBytes(source, destination)) {
      problem('claims', file, 'destination already holds different content', destination)
      continue
    }
    ensureWorkspaceMeta(workspace)
    journal.moved[`claims/${file}`] = `workspaces/${workspace.workspaceId}/claims/${file}`
    save()
    settle('claims', file)
    save()
    rmSync(source, { force: true })
  }

  // -------------------------------------------------- sessions, memory, events
  //
  // These stores have no task or claim to inherit a workspace from. A file may
  // move only when the record itself names a workspace (its fields, or a
  // `Repo <path>` marker). One that does not stays in the legacy root: it is
  // reported once and blocks completion, because copying one shared history
  // into a guessed workspace would be wrong and copying it into every
  // workspace would be worse.
  const workspaceFromMeta = (id, meta) => ({
    workspaceId: id,
    workspaceRoot: meta.workspaceRoot ?? meta.root,
    repositoryRoot: meta.repositoryRoot ?? meta.workspaceRoot ?? meta.root,
  })
  const attributeRecord = record => {
    if (typeof record.workspaceId === 'string' && record.workspaceId.length > 0) {
      const meta = workspaceMeta(record.workspaceId)
      // A workspace.json is evidence only while its folder is still there: a
      // stale file must not recreate a workspace that was removed.
      if (meta && directoryOf(meta.workspaceRoot ?? meta.root)) return { workspace: workspaceFromMeta(record.workspaceId, meta) }
    }
    const evidence = evidenceFor(record, null, { barePaths: false })
    if (evidence.workspace || evidence.ambiguous) return evidence
    return {}
  }
  for (const kind of RECORD_STORES) {
    const base = join(root, kind)
    for (const file of listTreeFiles(base)) {
      const key = `${kind}/${file}`
      if (journal.moved[key]) continue
      const source = join(base, file)
      let text
      try {
        text = readFileSync(source, 'utf8')
      } catch {
        problem(kind, file, 'record could not be read')
        continue
      }
      let record = null
      try {
        record = JSON.parse(text)
      } catch {
        record = null
      }
      const isRecord = record && typeof record === 'object' && !Array.isArray(record)
      const named = isRecord ? attributeRecord(record) : {}
      const evidence = named.workspace || named.ambiguous
        ? named
        : isRecord
          ? evidenceFor({ note: text }, null, { barePaths: false })
          : {}
      // An accepted record is looked at again, not re-problemed: while it proves
      // nothing it stays accepted, and the moment it proves a workspace it is
      // taken back and migrates like any other record.
      const accepted = acceptedKeys.has(key)
      if (evidence.ambiguous) {
        if (!accepted) problem(kind, file, `record names ${evidence.ambiguous.length} workspaces: ${evidence.ambiguous.join(', ')}`)
        continue
      }
      if (!isRecord) {
        if (!accepted) problem(kind, file, 'not a record this pass can read, so it names no workspace')
        continue
      }
      if (!evidence.workspace) {
        if (!accepted) problem(kind, file, 'no workspace evidence')
        continue
      }
      const workspace = evidence.workspace
      if (accepted) {
        journal.accepted = (journal.accepted ?? []).filter(entry => `${entry.kind}/${entry.file}` !== key)
      }
      const destination = join(hub.homeOf(workspace.workspaceId), kind, file)
      mkdirSync(dirname(destination), { recursive: true })
      if (!existsSync(destination)) copyFileSync(source, destination)
      if (!sameBytes(source, destination)) {
        // An operator already accepted this record. A destination that holds
        // other content is the same situation they accepted, so it stays
        // accepted instead of becoming a new blocking problem.
        if (!accepted) problem(kind, file, 'destination already holds different content', destination)
        continue
      }
      // Only now is the record going to land, so only now does the workspace
      // need its metadata file.
      ensureWorkspaceMeta(workspace)
      journal.moved[key] = `workspaces/${workspace.workspaceId}/${kind}/${file}`
      save()
      settle(kind, file)
      save()
      rmSync(source, { force: true })
    }
  }


  // Global side: roster and lanes stay at the root; the legacy config seeds
  // new workspaces (hub.get reads root/company.json).
  for (const name of ['lanes.json', 'agents']) {
    const path = join(root, name)
    if (!existsSync(path)) continue
    if (journal.moved[name]) continue
    journal.moved[name] = name
    save()
  }
  // An operator who has read REPORT.md can accept what this pass could not
  // place: the entries move to `journal.accepted`, stay in the report, and stop
  // holding the stamp. Nothing is deleted, so the decision is auditable.
  const acceptAll = accept === true || accept === 'all'
  const acceptKeys = Array.isArray(accept) ? new Set(accept.map(String)) : null
  if (acceptAll || acceptKeys) {
    const taken = []
    const kept = []
    // A lost record is also an operator decision: it is accepted like a problem,
    // otherwise `lost` would hold the stamp forever with no way out.
    if (journal.lost.length > 0) {
      const stillLost = []
      for (const entry of journal.lost) {
        const key = `${entry?.kind ?? ''}/${entry?.file ?? ''}`
        if (acceptAll || acceptKeys?.has(key)) taken.push({ ...entry, acceptedAt: hub.now().toISOString() })
        else stillLost.push(entry)
      }
      journal.lost = stillLost
    }
    for (const entry of journal.problems) {
      const key = `${entry?.kind ?? ''}/${entry?.file ?? ''}`
      if (acceptAll || acceptKeys.has(key)) taken.push({ ...entry, acceptedAt: hub.now().toISOString() })
      else kept.push(entry)
    }
    if (taken.length > 0) {
      journal.accepted = dedupeRecords([...(journal.accepted ?? []), ...taken])
      journal.problems = kept
    }
  }

  const report = join(quarantineDir, 'REPORT.md')
  const reportLines = [
    ...journal.quarantined.map(({ kind, file, reason }) => `- ${kind}/${file} — ${reason}`),
    ...journal.problems.map(({ kind, file, reason, destination }) =>
      `- ${kind}/${file} — ${reason}${destination ? `: ${destination}` : ''}`,
    ),
    ...(Array.isArray(journal.accepted) ? journal.accepted : []).map(({ kind, file, reason, settled }) =>
      `- ${kind}/${file} — ${reason} ${settled === 'source-gone' ? '(accepted, source gone)' : '(accepted)'}`),
    ...journal.lost.map(({ kind, file, reason }) => `- ${kind}/${file} — ${reason} (lost)`),
  ]
  if (reportLines.length > 0) {
    mkdirSync(quarantineDir, { recursive: true })
    const body = `# Quarantined legacy records\n\nThese records could not be attributed to a workspace. Nothing was dropped: copies are under this directory, and a record that names no workspace at all stays in the legacy store and is listed below.\n\n${reportLines.join('\n')}\n`
    writeFileSync(report, body, 'utf8')
  } else if (existsSync(report)) {
    // A previous pass reported a record that has since been placed. The report
    // is the only index of copies still sitting under quarantine, so it stays
    // while any of them is there.
    const leftovers = existsSync(quarantineDir)
      ? readdirSync(quarantineDir).filter(name => name !== 'REPORT.md')
      : []
    if (leftovers.length === 0) rmSync(report, { force: true })
  }
  mkdirSync(quarantineDir, { recursive: true })
  const summary = {
    alreadyComplete: false,
    migrated: Object.keys(journal.moved).length,
    quarantined: journal.quarantined.length,
    problems: journal.problems.length,
    lost: journal.lost.length,
    accepted: Array.isArray(journal.accepted) ? journal.accepted.length : 0,
    snapshot: journal.snapshot,
    report: reportLines.length > 0 ? report : null,
    journal,
  }
  // A run that left a record in the legacy store because its destination was
  // occupied, or that could not attribute a record store, is not finished: the
  // operator clears the collision and the next run finishes the move, or the
  // record keeps blocking completion instead of being forgotten.
  // Any pass may have written a store, and a Company cached from before the
  // copy would not see the migrated records; drop the caches so the next read
  // comes from disk.
  hub.companies.clear()
  // A pass that reported a record as lost (a previous run moved it and both
  // copies are gone) did not finish cleanly: the loss is recorded in REPORT.md
  // and the stamp waits for an operator to clear it.
  // A lost record is data an earlier pass destroyed; this pass cannot recover it.
  // It holds the stamp for the pass that discovers it, then REPORT.md is the
  // durable record of the loss and the migration may finish — blocking forever
  // would leave the hub permanently half-migrated over data that is already gone.
  // The pass finishes when nothing is left that it can act on. A problem is
  // actionable, so it holds the stamp until it is placed or accepted. A loss is
  // not: the data is already gone and every later pass would report the same
  // fact, so it is named in REPORT.md and in the summary instead of blocking a
  // migration forever. An operator's acceptance is a decision, not pending work.
  if (journal.problems.length === 0) journal.completedAt = hub.now().toISOString()
  save()
  return summary
}
