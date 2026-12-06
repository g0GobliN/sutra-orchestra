/**
 * Director host plugin: CEO session initialization, configurable global worker
 * pool, specialist delegation, task board, memory scopes, company settings and
 * the HTTP surface used by the Company Control Center.
 */
import { randomUUID } from 'node:crypto'
import { AsyncLocalStorage } from 'node:async_hooks'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { ASSIGNMENT_OUTCOMES, DEFAULT_CONFIG, resolveHome } from './lib/core.js'
import { WorkspaceHub, createCompanyFacade } from './lib/hub.js'
import { repositoryRootOf, WorkspaceIdentityError } from './lib/workspace.js'
import { parseEvidence, passingEvidence, reviewEvidence } from './lib/evidence.js'
import { jsonSafe } from './lib/json.js'
import { createImprover } from './lib/improve.js'
import { createKanbanBridge, parseBoard, summarizeBoard, withoutMirrorBlocker } from './lib/kanban.js'
import { ceoSection, workerPrompt } from './lib/prompt.js'
import {
  agentForStage,
  evidenceDecision,
  flowOf,
  headShaOf,
  hostSignal,
  mergeShaOf,
  nextStep,
  parseVerdict,
  prUrlOf,
  recorded,
  specialistFor,
  stageBrief,
  stageSubject,
} from './lib/flow.js'
import { defaultPlan } from './lib/plan.js'
import { describe, latest } from './lib/transitions.js'
import { allowMerge, claimAllowance, clearClaim, consumeAllowance, hasAllowance, prNumberOf } from './lib/release.js'
import { ensureGoalFile, excludeGoals, recordGoal } from './lib/goals.js'
import { dueForSweep, purgeable, retentionHoursFrom, terminalAfterMsFrom } from './lib/retention.js'

export const name = 'dsh-director'
export const inject = ['tools', 'systemPrompt', 'webServer', 'subagents']

/** Harness tools that create agents outside the Director pool. */
const RAW_SPAWN_TOOLS = new Set([
  'subagent',
  'subagent_fork',
  'workflow',
  'summon_expert',
  'summon_experts',
  'spawn_teammate',
  'agent_teams_create',
  'agent_teams_add_member',
  'team_task_create',
])

const WORKER_NAME = /^[a-z][a-z0-9-]{0,31}$/

function textOf(content) {
  if (!Array.isArray(content)) return ''
  return content
    .map(block => {
      if (block === null || typeof block !== 'object') return ''
      if (block.type === 'text' && typeof block.text === 'string') return block.text
      return ''
    })
    .filter(Boolean)
    .join('\n')
}

// The host names a terminal run with one of its own stop reasons. Each maps to
// a distinct Director outcome: the CEO treats a refusal (a decision it must
// make) differently from a crash or a timeout.
const STOP_REASON_OUTCOME = Object.freeze({
  completed: 'COMPLETED',
  error: 'FAILED',
  aborted: 'CANCELLED',
  'max-tokens': 'TIMED_OUT',
  refusal: 'BLOCKED',
})

const OUTCOME_MARKER = /\bDIRECTOR-OUTCOME:\s*([A-Z_]+)\b/

/**
 * The outcome a host lifecycle event proves. The child may override it with a
 * marker in its last message (`DIRECTOR-OUTCOME: WAITING_EXTERNAL`), because
 * only the child knows that it stopped on purpose to wait for someone else.
 */
function outcomeFromRun(info, fallback = 'FAILED') {
  const text = textOf(info?.lastAssistantMessage)
  const marked = OUTCOME_MARKER.exec(text)?.[1]
  if (marked && ASSIGNMENT_OUTCOMES.includes(marked)) return marked
  if (info?.timedOut === true || info?.timeout === true) return 'TIMED_OUT'
  if (info?.cancelled === true || info?.aborted === true) return 'CANCELLED'
  const reason = String(info?.stopReason ?? info?.status ?? '').toLowerCase()
  return STOP_REASON_OUTCOME[reason] ?? fallback
}

/** The report a CEO receives for one assignment. */
function assignmentReportText(record) {
  const lines = [
    `DIRECTOR-OUTCOME: ${record.status}`,
    `Assignment ${record.assignmentId} ended ${record.status}.`,
    `- workspace: ${record.workspaceId ?? 'unknown'}`,
    `- task: ${record.taskId ?? 'none'}`,
    `- card: ${record.cardId ?? 'none'}`,
    `- agent: ${record.assignedAgentId ?? 'unknown'}`,
    `- stage: ${record.stage ?? 'none'}`,
    `- attempt: ${record.attempt ?? 1}`,
    `- child: ${record.childSessionId ?? record.childId ?? 'unknown'}`,
    `- parent session: ${record.parentSessionId ?? 'unknown'}`,
    `- started: ${record.startedAt ?? 'unknown'}`,
    `- settled: ${record.settledAt ?? 'unknown'}`,
  ]
  if (record.stopReason) lines.push(`- host stop reason: ${record.stopReason}`)
  if (record.blocker) lines.push(`- blocker: ${record.blocker}`)
  lines.push('', record.report || '(the child left no report text)')
  return lines.join('\n')
}

/**
 * The directory a live agent works in. The host exposes it on the agent
 * record and on its session header depending on how the agent was created
 * (root, subagent, restored session), so every shape the host documents is
 * accepted here. A missing cwd is null: the caller refuses rather than falling
 * back to the plugin's own working directory.
 */
function cwdOfAgent(agent) {
  for (const candidate of [
    agent?.cwd,
    agent?.workspaceRoot,
    agent?.workspace?.root,
    agent?.session?.header?.cwd,
    agent?.session?.cwd,
  ]) {
    if (typeof candidate === 'string' && candidate.trim().length > 0) return candidate.trim()
  }
  return null
}

function sessionIdOf(agent) {
  for (const candidate of [agent?.session?.id, agent?.sessionId, agent?.id]) {
    if (typeof candidate === 'string' && candidate.length > 0) return candidate
  }
  return 'unknown'
}

function agentName(value) {
  const base = String(value ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 28)
  const candidate = base.length === 0 ? 'worker' : /^[a-z]/.test(base) ? base : `w-${base}`
  return WORKER_NAME.test(candidate) ? candidate : 'worker'
}

// A child name is unique for the life of the parent session: the host refuses a
// second child under a name it already handed out. The name therefore carries
// the work, not only the role, so one roster agent can run a second card
// without being cloned into a new agent first.
// A short, stable digest of the whole task id: two tasks that differ only in
// their prefix must still get different child names.
function workTag(taskId) {
  const text = String(taskId ?? '')
  let hash = 0x811c9dc5
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index)
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  return hash.toString(36).padStart(6, '0').slice(-6)
}

// A child name is unique for the life of the parent session: the host refuses a
// second child under a name it already handed out. The name therefore carries
// the work, not only the role, so one roster agent can run a second card
// without being cloned into a new agent first.
function workerName(agentId, taskId, attempt) {
  const base = agentName(agentId)
  const tag = workTag(taskId)
  const round = Number.isInteger(attempt) && attempt > 0 ? `-${attempt}` : ''
  const suffix = `${tag}${round}`
  const room = Math.max(1, 32 - suffix.length - 1)
  const stem = base.slice(0, room).replace(/-+$/, '') || 'worker'
  const candidate = `${stem}-${suffix}`.replace(/-+$/, '').slice(0, 32).replace(/-+$/, '')
  return WORKER_NAME.test(candidate) ? candidate : `worker-${suffix}`
}

// The host is the only authority on which names are taken — a name can also be
// held by a child this plugin did not create. Exactly one retry with a fresh
// suffix keeps a card from failing over a name it cannot control; a second
// refusal is a real failure and is thrown, never turned into a missing child.
function retryName(name) {
  const suffix = randomUUID().slice(0, 4)
  const candidate = `${String(name ?? '').slice(0, 27).replace(/-+$/, '')}-${suffix}`
  return WORKER_NAME.test(candidate) ? candidate : `worker-${suffix}`
}

async function startWorkerChild(subagents, spec) {
  let name = spec.name
  // Attempt the planned name, then two more with a fresh suffix: the host can
  // already hold any name this plugin invents. A refusal for another reason, or
  // a fourth refusal, is a real failure and is thrown.
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      return await subagents.startActivation({ ...spec, name })
    } catch (error) {
      if (!/already used/i.test(String(error?.message ?? error ?? ''))) throw error
      if (attempt === 2) throw error
      name = retryName(name)
    }
  }
  throw new Error(`could not start a child for "${spec.name}"`)
}

function json(res, status, value) {
  const body = JSON.stringify(value)
  res.statusCode = status
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('cache-control', 'no-store')
  res.end(body)
}

async function readBody(req, limit = 1_000_000) {
  let size = 0
  const chunks = []
  for await (const chunk of req) {
    size += chunk.length
    if (size > limit) throw new Error('request body too large')
    chunks.push(chunk)
  }
  if (chunks.length === 0) return {}
  const text = Buffer.concat(chunks).toString('utf8')
  if (text.trim().length === 0) return {}
  try {
    const value = JSON.parse(text)
    if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error('expected a JSON object')
    return value
  } catch (error) {
    throw new Error(`request body must be a JSON object: ${String(error?.message ?? error)}`)
  }
}

export function apply(ctx, config = {}) {
  // One company store per workspace, one global specialist roster. The legacy
  // single store is partitioned once before anything reads it, so an upgrade
  // never loses the company's history (see lib/hub.js).
  const registry = (() => {
    try {
      return ctx.get?.('workspaceRegistry') ?? null
    } catch {
      return null
    }
  })()
  const hub = new WorkspaceHub({ root: resolveHome(config.home), registry })
  try {
    hub.migrate()
  } catch (error) {
    hub.logEvent('migration/failed', { error: String(error?.message ?? error) }, 'plugin')
  }
  // `company` is a facade over the store of the workspace this call belongs to.
  // Every tool handler, hook and ticker runs inside `storage.run(scope, ...)`,
  // so the existing call sites keep working while a store never answers for a
  // folder it does not own. Outside a scope, only the global roster is readable.
  const storage = new AsyncLocalStorage()
  const company = createCompanyFacade({ hub, storage })
  // Resolved once through the declared injection; guards and workers both need it.
  const subagents = ctx.subagents
  // Bundle config may pin defaults (for example `enforceGlobalSpawn: false` in a
  // restricted profile). Only keys the company already knows are accepted, and
  // they seed every workspace the hub opens.
  const overrides = Object.fromEntries(
    Object.entries(config).filter(([key]) => key !== 'home' && Object.hasOwn(DEFAULT_CONFIG, key)),
  )
  if (Object.keys(overrides).length > 0) hub.defaults = { ...hub.defaults, ...overrides }
  const ceoBySession = new Map()
  const ceoAgent = () => company.getAgent('ceo')

  /** The directory persisted for a specialist in the shared roster, if any. */
  const cwdOfRoster = id => {
    if (typeof id !== 'string' || id.length === 0) return null
    try {
      const record = hub.global().getAgent(id)
      return typeof record?.cwd === 'string' && record.cwd.trim().length > 0 ? record.cwd.trim() : null
    } catch {
      return null
    }
  }

  /** Resolve the workspace a live agent belongs to, or null when it cannot be. */
  const workspaceOf = agent => {
    if (!agent) return null
    try {
      // A live agent object does not always carry a directory (a child that
      // reports by id does not). The roster record the plugin persists for that
      // specialist does, so it is the second authority — never process.cwd().
      return hub.resolve({ cwd: cwdOfAgent(agent) ?? cwdOfRoster(agent?.id), sessionId: sessionIdOf(agent) })
    } catch {
      return null
    }
  }

  /**
   * The workspace a stored session record names, if the deployment kept one.
   * This is the session's own evidence, not a guess from another session.
   */
  const sessionScope = agent => {
    const id = sessionIdOf(agent)
    if (!id) return null
    try {
      const found = hub.findBySession(id)
      return found ? scopeOfCompany(found) : null
    } catch {
      return null
    }
  }

  /** The scope object every scoped call runs inside, or null when nothing names one. */
  const scopeOf = agent => {
    const workspace = workspaceOf(agent)
    if (workspace) return { workspace, company: hub.get(workspace) }
    return sessionScope(agent)
  }

  const scopeOfCompany = scoped => ({
    workspace: {
      workspaceId: scoped.workspace.id,
      workspaceRoot: scoped.workspace.root,
      repositoryRoot: scoped.workspace.repositoryRoot,
    },
    company: scoped,
  })

  /** Run `fn` against the workspace of `agent`; fail closed when there is none. */
  const runScoped = (agent, fn) => {
    const scope = scopeOf(agent)
    if (!scope) {
      throw new WorkspaceIdentityError('no workspace could be resolved for this agent', { agentId: agent?.id ?? null })
    }
    return storage.run(scope, fn)
  }

  /**
   * The workspace a tool call or guard belongs to. Every entry point resolves it
   * here, so a check and the work it guards can never land in two workspaces.
   */
  const scopeOfCall = (exec, args) => {
    const candidate = exec?.agent ?? exec?.session ?? args?.agent ?? null
    if (typeof candidate === 'string') {
      const found = candidate ? hub.findBySession(candidate) : null
      const scoped = found ? hub.get(found) : null
      if (scoped) return scopeOfCompany(scoped)
    }
    // A call that names nobody is the host speaking, not some other session: it
    // is answered by the session that opened the board. A call that names a
    // candidate it cannot place is refused instead of inheriting a neighbour.
    if (candidate === null || candidate === undefined) return ambientScope()
    return scopeOf(candidate)
  }

  /** The configuration that governs `agent`, or the deployment defaults. */
  const configFor = agent => {
    // The host itself may act without naming an agent; a named agent that cannot
    // be placed gets the deployment defaults rather than a neighbour's limits.
    if (!agent) {
      const ambient = ambientScope()
      return ambient ? ambient.company.config : { ...DEFAULT_CONFIG, ...hub.defaults }
    }
    const scope = scopeOf(agent)
    return scope ? scope.company.config : { ...DEFAULT_CONFIG, ...hub.defaults }
  }

  /**
   * The workspace a call belongs to when the caller does not name one: the last
   * board agent, then any known session, and only when the deployment has exactly
   * one workspace. Two or more workspaces and no context is ambiguous, so the
   * call fails closed rather than reading someone else's store.
   */
  const ambientScope = () => {
    if (kanbanAgent) {
      const resolved = scopeOf(kanbanAgent)
      if (resolved) return resolved
    }
    for (const agent of ceoBySession.values()) {
      const resolved = scopeOf(agent)
      if (resolved) return resolved
    }
    const all = hub.list()
    return all.length === 1 ? scopeOfCompany(all[0]) : null
  }

  // Before any workspace exists there is no scoped config to read; the event
  // records the deployment default, not a workspace's override.
  hub.logEvent('plugin/loaded', { root: hub.root, maxWorkers: ({ ...DEFAULT_CONFIG, ...hub.defaults }).maxWorkers }, 'plugin')

  // ------------------------------------------------------- kanban projection

  let kanbanAgent = null
  // The panel asks about a board, not about a tool call: it needs the agent of
  // the session that opened it. A single global would answer with whichever
  // session was created last, so the route keeps its own map and the tool paths
  // keep the last agent they were handed.
  //
  // Entries are kept live, not forever: a session that has not asked for a day
  // expires, `agent/disposed` drops its session at once, and the route reads
  // only live entries. A refusal says how many sessions are open, never which:
  // the map sits behind the host's own authenticated web server, but a session
  // id must not travel in an error body.
  const BOARD_AGENT_TTL_MS = 24 * 60 * 60 * 1000
  const boardAgents = new Map()
  const rememberBoardAgent = agent => {
    if (!agent) return null
    const id = sessionIdOf(agent)
    boardAgents.set(id, { agent, at: Date.now() })
    return id
  }
  const liveBoardAgents = () => {
    const cutoff = Date.now() - BOARD_AGENT_TTL_MS
    for (const [id, entry] of boardAgents) if (!(entry.at > cutoff)) boardAgents.delete(id)
    return [...boardAgents.entries()]
  }
  const forgetBoardAgent = agent => {
    if (agent) boardAgents.delete(sessionIdOf(agent))
  }
  const boardAgentFor = req => {
    const wanted = String(req?.headers?.['x-sutra-session'] ?? '')
    if (wanted) {
      const entry = boardAgents.get(wanted)
      if (!entry) return null
      entry.at = Date.now()
      return entry.agent
    }
    const live = liveBoardAgents()
    return live.length === 1 ? live[0][1].agent : null
  }
  // A page on another origin can reach a loopback port with a cross-origin
  // request, and the host hands a route the raw request, not the identity
  // behind it: the strongest check available here is that the request came
  // from a page served by this host. A local process is not separable from the
  // owner and is out of scope for a plugin route.
  const LOCAL_ORIGIN = /^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?(?:\/|$)/
  const localRequest = req => {
    const origin = req?.headers?.origin ?? req?.headers?.referer
    return origin === undefined || origin === '' || LOCAL_ORIGIN.test(String(origin))
  }
  const boardRefusal = req => {
    // A request that named a session is told that session is not open, not
    // that several are: naming one is already unambiguous.
    if (String(req?.headers?.['x-sutra-session'] ?? '')) {
      return { status: 404, body: { ok: false, error: 'that session is not open' } }
    }
    return liveBoardAgents().length > 1
      ? { status: 409, body: { ok: false, error: 'several sessions are open; name one with the x-sutra-session header' } }
      : { status: 400, body: { ok: false, error: 'no live agent has opened a Director turn yet' } }
  }
  // Terminal task statuses end a card's clock; a card that reached one keeps a
  // finishedAt even when its column is not the board's single completed column.
  const TERMINAL_STATUSES = ['COMPLETED', 'CANCELLED', 'FAILED']
  // The last status and worker stamped on a card. One entry per card instead of
  // three ever-growing sets: a card that is reopened runs again and must stamp
  // again, and an entry can be dropped the moment its card is finished.
  const stampedCards = new Map()
  /**
   * One board tool call through the host's tool service. The kanban bridge and
   * the Director's own board route share it, so a refusal surfaces as an Error
   * instead of travelling on as an empty board.
   */
  const kanbanCall = async (tool, args, agent = kanbanAgent) => {
    if (!agent) throw new Error('no live agent context for kanban sync')
    const outcome = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: `director-kanban-${randomUUID()}`, name: tool, arguments: JSON.stringify(args) }],
      signal: new AbortController().signal,
      agent,
    })
    const first = outcome?.results?.[0]?.result
    if (first?.isError) throw new Error(textOf(first.content) || `${tool} failed`)
    if (first?.value !== undefined) {
      const refusal = first.value && typeof first.value === 'object' && typeof first.value.error === 'string' ? first.value.error : null
      if (refusal) throw new Error(refusal)
      return first.value
    }
    try {
      const parsed = JSON.parse(textOf(first?.content))
      if (parsed && typeof parsed === 'object' && typeof parsed.error === 'string') throw new Error(parsed.error)
      return parsed
    } catch (error) {
      if (error instanceof Error && !(error instanceof SyntaxError)) throw error
      return { text: textOf(first?.content) }
    }
  }
  // The bridge outlives any one workspace; its static options come from the
  // deployment defaults, and every card it touches is read inside the scope of
  // the call that triggered the sync.
  const bridgeDefaults = { ...DEFAULT_CONFIG, ...hub.defaults }
  const kanban = createKanbanBridge({
    options: {
      boardTitle: bridgeDefaults.kanban?.boardTitle ?? 'Director',
      cacheMs: bridgeDefaults.kanban?.cacheMs ?? 60_000,
      comments: bridgeDefaults.kanban?.syncComments !== false,
      // A task whose mirror stays broken must be visible on the Director board,
      // not only in an event stream.
      onTerminalFailure: (taskId, reason) => {
        // A mirror failure only blocks work that has not been handed on yet. A
        // card waiting on review, in PR or finished keeps the blocker that says
        // why it is there, and a board-wide outage must not paint every card.
        const task = company.getTask(taskId)
        const parked = ['REVIEW_REQUIRED', 'PR_OPEN', 'COMPLETED', 'CANCELLED', 'FAILED', 'BLOCKED']
        const inFlight = task && !parked.includes(task.status)
        if (inFlight) {
          const existing = task.blocker ? String(task.blocker) : ''
          const blocker = existing.includes('kanban-mirror')
            ? existing
            : existing
              ? `${existing}; kanban-mirror`
              : 'kanban-mirror'
          // getTask and updateTask run in the same synchronous turn, so the
          // composition above cannot lose a concurrent change between them.
          if (blocker !== existing) company.updateTask(taskId, { blocker }, 'director')
        }
        company.logEvent('kanban/failed', { taskId, reason, error: reason }, 'director')
      },
    },
    call: kanbanCall,
  })

  /**
   * Mirror one task onto the workspace kanban board. A board failure is logged
   * and never blocks the task itself: the Director board stays authoritative.
   */
  async function syncKanban(task, agent, reason) {
    if (!task || company.config.kanban?.enabled === false) return null
    if (!agent) return null
    try {
      const link = await kanban.syncTask(task, agent)
      if (link?.cardId && link.cardId !== task.kanbanCardId) {
        company.updateTask(task.id, { kanbanCardId: link.cardId }, 'director')
      }
      // The card carries who works on it and when: the board route reads those
      // fields back, so a stale worker is visible without a second store.
      if (link?.cardId) {
        try {
          const assignee = typeof task.assignee === 'string' ? task.assignee : ''
          const [agentId, workerId] = assignee.includes(':') ? assignee.split(':', 2) : [assignee || agent.id, undefined]
          const previous = stampedCards.get(link.cardId)
          const transition = previous?.status !== task.status
          // The agent is part of the key, not only the worker: a card handed to
          // another agent with the same (or no) worker must update its owner.
          if (transition || previous?.agentId !== agentId || previous?.workerId !== (workerId ?? null)) {
            await kanbanCall('kanban_update_card', { id: link.cardId, agentId, ...(workerId ? { workerId } : {}) }, agent)
            stampedCards.set(link.cardId, { status: task.status, agentId, workerId: workerId ?? null, taskId: task.id })
          }
          // Only a transition moves the clock: a repeated sync of a running card
          // must not keep resetting the start it already has.
          if (transition) {
            if (task.status === 'RUNNING') {
              await kanbanCall('kanban_heartbeat', { cardId: link.cardId }, agent)
            } else if (TERMINAL_STATUSES.includes(task.status)) {
              // The target column carries the finish: moving there stamps
              // finishedAt, and the board's own guard then agrees with the
              // Director instead of rejecting a second, redundant update. A
              // cancelled or failed card is not a completed one: it lands in
              // its own column, never in Done.
              const target = task.status === 'COMPLETED' ? 'done' : task.status === 'CANCELLED' ? 'cancelled' : 'failed'
              const columns = await kanban.ensureColumns(false, agent)
              const columnId = columns.get(target)
              if (columnId) await kanbanCall('kanban_move_card', { id: link.cardId, columnId }, agent)
              else company.logEvent('kanban/column-missing', { taskId: task.id, target }, 'director')
            }
          }
          if (TERMINAL_STATUSES.includes(task.status)) stampedCards.delete(link.cardId)
          // A stamp is a cache of live cards, not a ledger of every card seen.
          const live = new Set(company.listTasks().map(item => item.id))
          for (const [cardId, entry] of stampedCards) {
            if (entry?.taskId && !live.has(entry.taskId)) stampedCards.delete(cardId)
          }
      } catch (error) {
          company.logEvent('kanban/stamp-failed', { taskId: task.id, cardId: link.cardId, error: String(error?.message ?? error) }, 'director')
        }
      }
      // A card that synced again is no longer broken, so a mirror failure the
      // task recovered from must not keep claiming the board is stale.
      const current = company.getTask(task.id)
      if (current) {
        const blocker = withoutMirrorBlocker(current.blocker)
        if (blocker !== current.blocker) company.updateTask(task.id, { blocker }, 'director')
      }
      company.logEvent('kanban/synced', { taskId: task.id, cardId: link?.cardId ?? null, column: link?.column ?? null, reason }, 'director')
      return link
    } catch (error) {
      // The bridge reports a terminal failure through `onTerminalFailure`; this
      // fallback keeps the event stream honest when it did not report (a bridge
      // configured without that hook).
      if (!error?.kanbanReported) {
        company.logEvent('kanban/failed', { taskId: task.id, reason, error: String(error?.message ?? error) }, 'director')
      }
      return null
    }
  }

  /**
   * Move a card's heartbeat. The board answers a missing or finished card on
   * its own, so this never throws into a progress handler.
   */
  async function heartbeatCard(cardId, sessionId) {
    // The card belongs to a task, and the task belongs to a session: the
    // heartbeat must run under that session's agent, never whichever agent
    // happened to be handed to the plugin last.
    const agent = sessionId ? ceoBySession.get(sessionId) ?? null : null
    if (!cardId || !agent) return
    try {
      const answer = await kanbanCall('kanban_heartbeat', { cardId }, agent)
      // A refused heartbeat means the board no longer has this card running: say
      // so once instead of reporting progress for a clock that has stopped.
      const ignored = typeof answer?.message === 'string' && /ignored/i.test(answer.message)
      if (ignored) company.logEvent('kanban/heartbeat-ignored', { cardId, message: answer.message }, 'director')
    } catch (error) {
      company.logEvent('kanban/heartbeat-failed', { cardId, error: String(error?.message ?? error) }, 'director')
    }
  }

  // ------------------------------------------------------------------ retention

  /**
   * Delete cards nobody has touched for days (issue #46). The CEO calls this
   * from the startup path and from pump/status — the two places that run "now
   * and then" — and `dueForSweep` throttles it to once per `sweepEveryMs` so a
   * busy pump loop does not scan the store on every turn.
   *
   * The record is deleted first and the mirrored card second: a board failure
   * must not stop the sweep for every other card, so it is logged and the
   * sweep continues. One event names every purge; an empty sweep logs nothing.
   */
  async function sweepTasks(reason, agent = null) {
    const policy = company.config.retention ?? {}
    if (policy.enabled === false) return { skipped: 'disabled', purged: [] }
    const now = Date.now()
    if (!dueForSweep(company.lastSweepAt(), now, policy.sweepEveryMs)) {
      return { skipped: 'throttled', purged: [] }
    }
    if (agent) {
      kanbanAgent = agent
      rememberBoardAgent(agent)
    }
    const { purge } = purgeable(company.listTasks(), {
      now,
      // The owner picks the terminal window in whole hours (issue #76); the
      // built-in 48h constant stays the fallback any other caller relies on.
      terminalAfterMs: terminalAfterMsFrom(company.config),
      staleAfterMs: policy.staleAfterMs,
    })
    const purged = []
    try {
      for (const entry of purge) {
        const task = company.getTask(entry.id)
        if (!task) continue
        if (task.kanbanCardId) {
          // The record and the card live in different stores, so the card goes
          // first. Without a live agent the bridge cannot reach the board: keep
          // the record and let a later pump/status sweep with one delete both.
          // If the board refuses, the record also stays so the card is not
          // orphaned on the board with no way to find it again.
          if (!kanbanAgent) continue
          try {
            await kanban.deleteCard(task.kanbanCardId, kanbanAgent)
          } catch (error) {
            company.logEvent('kanban/failed', { taskId: entry.id, cardId: task.kanbanCardId, reason: 'retention', error: String(error?.message ?? error) }, 'director')
            continue
          }
        }
        if (!company.deleteTask(entry.id).deleted) continue
        purged.push({ id: entry.id, reason: entry.reason, idleMs: entry.idleMs })
      }
      if (purged.length > 0) {
        company.logEvent('tasks/purged', {
          reason,
          ids: purged.map(entry => entry.id),
          idleMs: Object.fromEntries(purged.map(entry => [entry.id, entry.idleMs])),
        }, 'controller')
      }
      // Finished cards age on the same clock, but through an explicit call: a
      // board save must never drop cards as a side effect of a move or a comment.
      if (kanbanAgent) {
        try {
          await kanbanCall('kanban_sweep_cards', {}, kanbanAgent)
        } catch (error) {
          company.logEvent('kanban/failed', { reason: 'sweep', error: String(error?.message ?? error) }, 'director')
        }
      }
    } finally {
      // The clock must move even when one card failed, otherwise the throttle
      // would retry the failed card on every pump/status call.
      company.markSwept(Date.now())
    }
    return { skipped: null, purged }
  }

  // ---------------------------------------------------- self-improvement loop

  // Improvements are execution state, so each workspace keeps its own file and
  // the facade picks the improver of the workspace this call belongs to.
  const improvers = new Map()
  const improverFor = scoped => {
    const existing = improvers.get(scoped.workspace.id)
    if (existing) return existing
    const created = createImprover({ home: scoped.dir.root, company: scoped, config: () => scoped.config })
    improvers.set(scoped.workspace.id, created)
    return created
  }
  // The ticker and the review clock reach the improver without an agent, so a
  // read answers empty and says so instead of throwing from a getter.
  const missedImprover = new Set()
  const improver = new Proxy({}, {
    get(_target, property) {
      const scoped = storage.getStore()?.company ?? null
      if (!scoped) {
        // A timer or a route reading the improver must not throw: with several
        // workspaces an unscoped read answers empty and says so once, while a
        // write still refuses because it cannot know where the record belongs.
        if (!missedImprover.has(String(property))) {
          missedImprover.add(String(property))
          hub.logEvent('improve/unresolved', { property: String(property) }, 'plugin')
        }
        if (property === 'list' || property === 'review') return () => []
        return () => {
          throw new WorkspaceIdentityError('improvements need a workspace context', { property: String(property) })
        }
      }
      const value = improverFor(scoped)[property]
      return typeof value === 'function' ? value.bind(improverFor(scoped)) : value
    },
  })
  let lastReviewAt = 0

  /** Review at most once a minute, and always after a failure. */
  function selfReview(agent, force = false) {
    if (company.config.selfImprove?.enabled === false) return []
    const now = Date.now()
    if (!force && now - lastReviewAt < 60_000) return []
    lastReviewAt = now
    kanbanAgent = agent ?? kanbanAgent
    rememberBoardAgent(agent ?? kanbanAgent)
    try {
      const created = improver.review('ceo')
      if (created.length) {
        company.logEvent('improve/reviewed', { created: created.map(item => item.id), actor: 'ceo' }, 'ceo')
      }
      return created
    } catch (error) {
      company.logEvent('improve/failed', { error: String(error?.message ?? error) }, 'ceo')
      return []
    }
  }

  /** Resolve the scope an event payload belongs to (agent, session or child). */
  const scopeForInfo = info => {
    const childId = info?.id ?? info?.childId ?? null
    if (childId) {
      // A child recorded at spawn time answers even after its worker released.
      const remembered = hub.workspaceForChild(childId)
      if (remembered) {
        const scoped = hub.get(remembered)
        if (scoped) return scopeOfCompany(scoped)
      }
      for (const scoped of hub.list()) {
        if (scoped.workers.active.some(item => item.childId === childId)) return scopeOfCompany(scoped)
      }
      // A child that has already been released still names its workspace
      // through the roster record that started it.
      const rosterScope = scopeOf({ id: childId })
      if (rosterScope) return rosterScope
    }
    const agent = info?.agent
      ?? (typeof info?.sessionId === 'string' ? ceoBySession.get(info.sessionId) : null)
      ?? (info ? ceoBySession.get(sessionIdOf(info)) : null)
      ?? null
    if (agent) return scopeOf(agent)
    return null
  }

  /**
   * Register a host hook inside the workspace of the agent it concerns. An
   * event that resolves to no workspace is logged, not run against a global
   * store: a task from another folder must never be written by this hook.
   */
  // Lifecycle events that keep the pool honest (a finished child must free its
  // slot, a disposed agent must leave the roster) are declared `needsWorkspace:
  // false`: they run even when the event carries nothing that names a
  // workspace, and a handler that still cannot reach a store records the miss
  // instead of throwing away the event. Everything that writes task state stays
  // scoped, because writing it into the wrong workspace is the defect this
  // change removes.
  // Events that keep the pool honest also run when nothing in the payload names
  // a workspace: a finished child must free its slot and a new agent must be
  // registered even if the host supplied no folder. So there are two runners and
  // the difference between them is explicit in the registration, not hidden in a
  // default argument.
  const LIFECYCLE_EVENTS = new Set(['agent/created', 'agent/disposed', 'subagent/progress', 'subagent/end'])

  const park = (event, payload, error) => {
    hub.parkUndelivered(event, payload)
    hub.logEvent('event/undelivered', {
      event,
      reason: String(error?.message ?? error ?? 'no workspace resolves for this event'),
      code: isWorkspaceIdentityError(error) ? error.code : null,
    }, 'plugin')
  }

  /**
   * Deliver one settled assignment to the session that spawned the child.
   * `hub.deliverReport` writes the report first and parks it when the parent
   * cannot be placed, so a failure here cannot lose the outcome. A duplicate
   * lifecycle event never reaches this function because settling is once-only.
   */
  const deliverAssignment = record => {
    if (!record) return null
    const text = assignmentReportText(record)
    const delivered = hub.deliverReport({ ...record, text })
    if (delivered?.ok) company.markAssignmentDelivered(record.assignmentId)
    // The CEO session is told through the host's own channel when it is live. A
    // host without that API still has the durable report, which is the record.
    const parent = ceoBySession.get(record.parentSessionId) ?? null
    const send = ctx.subagents?.sendMessage
    // One notice per assignment: a parked report retried on the next tick finds
    // the marker set and stays quiet.
    if (delivered?.ok && record.notifiedAt !== true && parent && typeof send === 'function') {
      company.markAssignmentNotified(record.assignmentId)
      try {
        Promise.resolve(send.call(ctx.subagents, parent, record.parentSessionId, [{ type: 'text', text }], { delivery: 'parent' }))
          .catch(error => company.logEvent('report/notify-failed', {
            assignmentId: record.assignmentId,
            parentSessionId: record.parentSessionId,
            error: String(error?.message ?? error),
          }, 'controller'))
      } catch (error) {
        company.logEvent('report/notify-failed', {
          assignmentId: record.assignmentId,
          parentSessionId: record.parentSessionId,
          error: String(error?.message ?? error),
        }, 'controller')
      }
    }
    company.logEvent('assignment/reported', {
      assignmentId: record.assignmentId,
      status: record.status,
      parentSessionId: record.parentSessionId,
      placed: delivered?.ok === true,
      parked: delivered?.parked === true,
      duplicate: delivered?.duplicate === true,
    }, 'controller')
    return delivered
  }

  // Always runs. The handler is invoked whether or not a workspace resolves, and
  // a failure — including one inside a resolved scope — is recorded and parked so
  // it can be replayed, never rethrown into the host's emitter (a slot would stay
  // taken and the host would see the failure as its own).
  const onLifecycle = (event, handler) => ctx.on(event, (...args) => {
    const payload = args[0] ?? {}
    const scope = scopeForInfo(payload)
    try {
      return scope ? storage.run(scope, () => handler(...args)) : handler(...args)
    } catch (error) {
      park(event, payload, error)
      return null
    }
  })

  // Writes task state, so it needs to know where to write. A payload that names
  // no workspace is parked rather than guessed: writing it into the wrong
  // workspace is the defect this change removes.
  const onScoped = (event, handler) => ctx.on(event, (...args) => {
    const payload = args[0] ?? {}
    const scope = scopeForInfo(payload)
    if (!scope) {
      hub.logEvent('workspace/unresolved', { event, payload: Object.keys(payload) }, 'plugin')
      park(event, payload, null)
      return null
    }
    try {
      return storage.run(scope, () => handler(...args))
    } catch (error) {
      // Same rule as a lifecycle handler: a store write failure is recorded,
      // not thrown back into the host's emitter.
      park(event, payload, error)
      return null
    }
  })

  const scopedOn = (event, handler, { needsWorkspace = !LIFECYCLE_EVENTS.has(event) } = {}) => (
    needsWorkspace ? onScoped(event, handler) : onLifecycle(event, handler)
  )

  // ------------------------------------------------------------------ prompts

  ctx.systemPrompt.section({
    name: 'dsh-director:ceo',
    order: 118,
    text: context => {
      let scope = null
      try {
        scope = context?.scope ?? null
      } catch {
        scope = null
      }
      if (scope === null || scope === undefined) return ''
      let root = null
      try {
        root = ctx.subagents?.rootOf?.(scope) ?? null
      } catch {
        root = null
      }
      if (root !== scope) return ''
      const resolved = scopeOf(scope)
      // A prompt for a folder this hub cannot place must not read another
      // folder's store: the session gets no CEO section instead.
      if (!resolved) return ''
      return storage.run(resolved, () => ceoSection(company, sessionIdOf(scope)))
    },
  })

  // -------------------------------------------------------- session bootstrap

  scopedOn('agent/created', ({ agent }) => {
    let root = null
    try {
      root = ctx.subagents?.rootOf?.(agent) ?? null
    } catch {
      root = null
    }
    if (root !== agent) return
    const sessionId = sessionIdOf(agent)
    ceoBySession.set(sessionId, agent)
    // A session's root agent is the only context the board needs, and it
    // exists before any tool runs: taking it here means the panel shows the
    // board the moment the host opens, instead of erroring until someone
    // happens to call a Director tool first.
    kanbanAgent = agent
    rememberBoardAgent(agent)
    const file = join(company.dir.sessions, `${sessionId}.json`)
    if (!existsSync(file)) {
      mkdirSync(company.dir.sessions, { recursive: true })
      writeFileSync(file, `${JSON.stringify({ sessionId, agentId: agent.id, startedAt: new Date().toISOString(), cwd: agent.cwd ?? null }, null, 2)}\n`, 'utf8')
    }
    if (company.readMemory('session', sessionId).trim().length === 0) {
      company.writeMemory('session', sessionId, `# Session ${sessionId}\n\n- Started ${new Date().toISOString()}\n- CEO: ${agent.id}\n`, 'system')
    }
    company.logEvent('session/created', { sessionId, agentId: agent.id }, 'ceo')
  })

  scopedOn('agent/disposed', ({ agent }) => {
    if (!agent) return
    const sessionId = sessionIdOf(agent)
    // A disposed child that never emitted `subagent/end` crashed: the host
    // removed it without a terminal run result. Some hosts dispose just before
    // the final run result arrives, so the settlement waits one turn of the
    // loop and a racing `subagent/end` wins; settling is once-only, so a late
    // dispose finds nothing left to report.
    const disposeTimer = setTimeout(() => {
      try {
        const record = company.assignmentForChild(agent.id, sessionId)
        if (!record) return
        // A dispose can overtake a child that is still finishing; only the host
        // can say it is gone, and only a missing answer settles it as crashed.
        if (hostChildIsLive(record) === true) return
        const settled = company.settleAssignment({ assignmentId: record.assignmentId }, {
          status: 'CRASHED',
          blocker: 'the child was disposed before reporting an outcome',
          stopReason: 'disposed',
        })
        deliverAssignment(settled)
      } catch (error) {
        hub.logEvent('assignment/dispose-unresolved', { sessionId, error: String(error?.message ?? error) }, 'plugin')
      }
    }, 250)
    disposeTimer.unref?.()
    forgetBoardAgent(agent)
    ceoBySession.delete(sessionId)
  }, { needsWorkspace: false })

  // --------------------------------------------------------- worker lifecycle

  // Host lifecycle events name the child as `id`; older shapes used `childId`.
  // One helper keeps progress and end from drifting apart.
  const eventChildId = info => info?.id ?? info?.childId ?? null
  const workerForEvent = info => {
    const childId = eventChildId(info)
    if (!childId) return null
    return company.workers.active.find(item => item.childId === childId) ?? null
  }

  // The subagent service exposes no live-session list to a plugin, so a slot
  // is reconciled from its heartbeat (see Company.reconcileWorkers); this
  // listener keeps that heartbeat fresh whenever a host does emit progress.
  scopedOn('subagent/progress', info => {
    // Not every host emits progress; when one does, it proves the child is alive.
    const progress = company.assignmentForProgress(info)
    if (progress) company.heartbeatAssignment(progress.childId, progress.childSessionId)
    const worker = workerForEvent(info)
    if (!worker) return
    company.heartbeat(worker.id)
    // Progress also renews the task lease, so a long stage cannot lose it.
    if (worker.taskId) company.refreshClaim(worker.taskId, worker.claimLock ?? undefined)
    // The same signal keeps the card's clock fresh: a card whose worker is
    // emitting progress is never reported as stale.
    const task = worker.taskId ? company.getTask(worker.taskId) : null
    if (task?.kanbanCardId) void heartbeatCard(task.kanbanCardId, task.sessionId)
  })

  // One line per parked report whose parent cannot be placed, so an operator
  // sees it without the tick re-logging the same report every minute. The set
  // is built once, outside the tick, because a set rebuilt inside it would
  // forget what it had already said.
  const parkNoted = new Set()
  /**
   * Last resort for a delivered copy whose file could not be marked: the parent
   * has the report, so this process must not hand it over again. Empty in the
   * ordinary case, where the mark lives in the file and survives a restart.
   */
  const deliveredParked = new Set()
  function parkUnplaceable(report, error) {
    if (parkNoted.has(report.assignmentId)) return
    parkNoted.add(report.assignmentId)
    hub.logEvent('report/unplaceable', {
      assignmentId: report.assignmentId,
      parentSessionId: report.parentSessionId,
      reason: error
        ? `the parent lookup failed: ${describeError(error)}`
        : 'the hub knows no workspace for the parent session',
    })
  }

  // Not every host emits `subagent/progress`, so a running worker can look
  // dead while it is simply thinking. One slow ticker proves liveness: it
  // renews the company heartbeat (which keeps the slot from being reconciled
  // away) and moves the card's clock, so the board shows an agent at work
  // instead of a card that went quiet. Sixty seconds is slow enough to cost
  // nothing and fast enough that a card never reads as stale.
  //
  // The tick is the one place where a single bad record could take the whole
  // host down: it runs on a timer, outside any request, so an escaping throw
  // becomes an uncaughtException. Every unit of work below is therefore
  // isolated on its own, and a failure is logged rather than propagated. A
  // tick that is still running when the next one fires is skipped, so a slow
  // workspace cannot stack ticks on top of each other.
  // Ownership of the running tick is the run's own object, not a flag: only the
  // run holding it clears it, so a body that resumes late can never free the
  // guard of a newer one.
  //
  // The body runs only from the interval and is synchronous, so today two ticks
  // cannot overlap and the guard does not fire. It stays because not overlapping
  // is a requirement rather than an accident of the current code: the day the
  // body awaits anything, or a second caller asks for a catch-up run, the guard
  // is already in place and needs no change to start working. One comparison per
  // minute is a fair price for the requirement surviving a refactor.
  let running = null
  const livenessTick = setInterval(() => {
    if (running) {
      recordTickProblem(null, 'tick/skipped', { reason: 'the previous tick is still running' })
      return
    }
    const mine = {}
    running = mine
    try {
      runLivenessTick()
    } catch (error) {
      // Last resort: an error this far up would otherwise kill the process.
      recordTickProblem(null, 'tick/failed', { error: describeError(error) })
    } finally {
      if (running === mine) running = null
    }
  }, 60 * 1000)

  /** A message safe to log: an error's text, never the error object itself. */
  function describeError(error) {
    return String(error?.message ?? error)
  }

  /**
   * Log a problem without letting the log itself become one more failure.
   * `scoped` is the workspace whose company store should carry the line; when
   * the failure happened before a workspace was known, the hub records it.
   */
  function recordTickProblem(scoped, type, data) {
    // A workspace whose store is the thing that failed cannot record its own
    // failure, so the line falls back to the hub rather than being lost.
    if (scoped) {
      try {
        scoped.logEvent(type, data, 'controller')
        return
      } catch {
        // fall through: the hub keeps the record instead
      }
    }
    try {
      hub.logEvent(type, data, 'controller')
    } catch {
      // The tick's job is to keep running; a lost log line is the lesser harm.
    }
  }

  /**
   * Renew every workspace's clock and retry the reports parked for delivery.
   * Each workspace and each parked report is handled in isolation, so one
   * broken store or one undeliverable report leaves the rest of the tick
   * working. Nothing here throws.
   */
  function runLivenessTick() {
    // No request context exists on a ticker, so the loop asks the hub for every
    // workspace and enters each one explicitly. A folder's slots are renewed by
    // its own store only.
    for (const scoped of hub.list()) {
      try {
        storage.run(scopeOfCompany(scoped), () => renewWorkspace(scoped))
      } catch (error) {
        // A workspace whose store is unreadable must not stop the others.
        recordTickProblem(scoped, 'tick/workspace-failed', {
          workspaceId: scoped?.workspace?.id ?? null,
          error: describeError(error),
        })
      }
    }

    // A session resolves to one workspace for the whole tick: many reports can
    // share a parent, and findBySession scans every workspace.
    const placements = new Map()
    const placementOf = sessionId => {
      if (!placements.has(sessionId)) placements.set(sessionId, hub.findBySession(sessionId))
      return placements.get(sessionId)
    }

    // Parked reports are global, but delivery must run in the parent's
    // workspace scope because the company facade is scope-dependent. The hub
    // mutation that removes a delivered copy happens after that scope closes:
    // the parked store belongs to the hub, not to a company.
    let parked
    try {
      parked = hub.parkedReports()
    } catch (error) {
      // Without the list there is nothing to retry, but the tick still ends
      // cleanly and the durable copies stay where they are.
      recordTickProblem(null, 'tick/parked-unreadable', { error: describeError(error) })
      // The retry queue is unknown, so nothing can be filtered this tick. A
      // ledger id may only be forgotten against a list that was actually read,
      // and this reader shares the directory that just failed: asking it here
      // would throw out of the very catch that exists to contain that failure.
      // The prune of the next readable tick does the forgetting.
      // The naming ledger is left alone: clearing it would name every report
      // again once the list is readable. Ids of reports that left the queue
      // during the outage are pruned by the first tick that can read the list.
      //
      // The copies held in memory are not waiting on that list: each one is a
      // file of its own, and a restart during the outage would not know the
      // parent already has it. They are settled before the tick gives up.
      settleDeliveredParked()
      return
    }
    // Anyone may deliver a copy (a request path, another host), so the memory of
    // what has already been named is pruned against what is still on disk: an id
    // that left the queue is forgotten, and can be named again if it returns.
    // A copy whose unlink failed is still on disk but already delivered, so it
    // leaves the retry queue until its file is gone. Forgetting it while the
    // file is still there would hand the parent the same report again.
    const retryable = parked.filter(report => !deliveredParked.has(report.assignmentId))
    // The naming ledger follows what the disk still lists as waiting, not the
    // retry subset: an id held back by this process is still one the parent has
    // to be resolved for, so pruning it here would name the same report again on
    // the tick that finally retries it. Only ids whose copies left the disk go.
    const onDisk = new Set(parked.map(report => report.assignmentId))
    for (const assignmentId of parkNoted) if (!onDisk.has(assignmentId)) parkNoted.delete(assignmentId)
    // Bounded by the queue, always: an id this tick drops is forgotten here, and
    // the prune above forgets an id another path dropped.
    for (const report of retryable) {
      try {
        retryParkedReport(report, placementOf)
      } catch (error) {
        // One report's failure must not stop the reports queued behind it.
        recordTickProblem(null, 'tick/report-failed', {
          assignmentId: report?.assignmentId ?? null,
          error: describeError(error),
        })
      }
    }

    settleDeliveredParked()

    // A copy whose unlink failed is out of the queue but still on disk. Its
    // content is bookkeeping — the delivery is recorded in `reports/` and the
    // event log — so it is cleared here rather than left to pile up.
    try {
      // The last-resort ledger may forget an id only once its file is gone:
      // clearing it wholesale would let a copy whose mark could not be written
      // be handed over a second time. The two readers together cover every file
      // on disk, marked delivered or not.
      if (deliveredParked.size > 0) {
        const onDisk = new Set([
          ...hub.parkedReports().map(report => report.assignmentId),
          ...hub.deliveredParkedReports().map(report => report.assignmentId),
        ])
        for (const assignmentId of deliveredParked) {
          // Only a file that is really gone may be forgotten: the list readers
          // skip a copy they cannot parse, and forgetting that one would hand it
          // over again as soon as it became readable.
          if (onDisk.has(assignmentId)) continue
          if (hub.hasParkedReport(assignmentId)) continue
          deliveredParked.delete(assignmentId)
        }
      }
      // The reconcile above runs first so a copy another host marked mid-tick is
      // still visible to it; only then are the marked copies swept.
      hub.purgeDeliveredParkedReports()
    } catch (error) {
      recordTickProblem(null, 'tick/purge-failed', { error: describeError(error) })
    }
  }

  /**
   * Give every copy held in memory its durable mark, then clear it away. A copy
   * lands here when both the unlink and the marker failed, so this process is
   * the only record that the parent already has the report and a restart would
   * hand it over again. Each file is touched on its own, so one unreadable file
   * or directory cannot stop the others.
   */
  function settleDeliveredParked() {
    for (const assignmentId of deliveredParked) {
      try {
        // The marker is retried first: a copy that can be marked keeps the
        // record a restart needs, which is the whole point of settling it. It is
        // removed either way — the parent already has the report, so the file is
        // bookkeeping, and a file that cannot be parsed can never be marked. What
        // must not happen is forgetting the id while the file is still there.
        hub.markParkedReportDelivered(assignmentId)
        if (hub.dropParkedReport(assignmentId) === false) continue
        if (hub.hasParkedReport(assignmentId)) continue
        deliveredParked.delete(assignmentId)
      } catch {
        // Still unwritable: keeping the id is what stops a second delivery.
      }
    }
  }

  /** One workspace's renewal pass. Throws to the caller, which logs it. */
  function renewWorkspace(scoped) {
    // A card that is no longer running must not keep a slot, whatever the
    // worker registry says: finish, cancel and requeue all release here.
    scoped.releaseClosedWorkers()
    for (const worker of scoped.workers.active) {
      if (!worker?.taskId) continue
      // A registry restored from disk describes children of an earlier host
      // process; only a real progress event may revive one (see Company.init).
      if (worker.adopted) continue
      scoped.heartbeat(worker.id)
      scoped.refreshClaim(worker.taskId, worker.claimLock ?? undefined)
      const task = scoped.getTask(worker.taskId)
      if (task?.kanbanCardId) void heartbeatCard(task.kanbanCardId, task.sessionId)
    }
    // Children that died without an end event are reclaimed by their heartbeat.
    scoped.reconcileWorkers()
    // An assignment whose child stopped answering is reported, not left
    // silent. The host is asked first: only it can say a child is gone.
    for (const record of scoped.sweepAssignments(hostChildIsLive)) {
      try {
        deliverAssignment(record)
      } catch (error) {
        // The sweep already settled the record, so it is out of the active list
        // and the next tick would not look at it again. A copy on disk is what
        // keeps a failed write from losing the report: the parked retry picks it
        // up, exactly as it does for a parent that was not there yet.
        recordTickProblem(scoped, 'assignment/delivery-failed', {
          assignmentId: record?.assignmentId ?? null,
          error: describeError(error),
        })
        try {
          hub.parkReport({ ...record, status: record.status, text: assignmentReportText(record), reason: 'delivery-failed' })
        } catch (parkingError) {
          recordTickProblem(scoped, 'assignment/repark-failed', {
            assignmentId: record?.assignmentId ?? null,
            error: describeError(parkingError),
          })
        }
      }
    }
  }

  /** One parked report's delivery attempt. Never throws to the caller. */
  function retryParkedReport(report, placementOf) {
    let placement
    try {
      placement = placementOf(report.parentSessionId)
    } catch (error) {
      // A lookup that throws leaves the parent just as unreachable as a hub
      // that does not know it, so it is named once and the copy is kept.
      parkUnplaceable(report, error)
      return
    }
    const scoped = placement ? hub.get(placement) : null
    if (!scoped) {
      // A parent this hub cannot place will not appear later by itself, and a
      // silent `continue` would hide it forever. Name it once and keep the
      // durable copy so an operator can still act on it.
      parkUnplaceable(report)
      return
    }
    const delivered = storage.run(scopeOfCompany(scoped), () => {
      // The parked copy is the record: drop it only once the parent has
      // actually received the report, so a failed attempt stays retryable.
      // `deliverAssignment` reaches `hub.deliverReport()`, which parks the
      // report again by itself when the parent cannot be placed or the
      // workspace disagrees; any other refusal leaves the copy where it is.
      try {
        return deliverAssignment(report)
      } catch (error) {
        // Logging must not abort the tick: a throw here would skip every
        // remaining parked report.
        recordTickProblem(scoped, 'report/retry-failed', {
          assignmentId: report.assignmentId,
          error: describeError(error),
        })
        return null
      }
    })
    // A refusal needs no re-parking: the copy was never removed, so it is still
    // where the next tick looks for it. Only a delivered report loses its copy.
    if (delivered?.ok) {
      // The parent has the report; the file is only bookkeeping now. A failed
      // unlink must not turn a delivered report into a second delivery, so the
      // failure is named and the copy is left for the ledger check to clear.
      try {
        hub.dropParkedReport(report.assignmentId)
      } catch (error) {
        // The failed unlink is a delivery trace, so it is named once here. The
        // copy is settled by the next step, and repeating this line every minute
        // would say nothing new.
        recordTickProblem(scoped, 'report/undroppable', {
          assignmentId: report.assignmentId,
          error: describeError(error),
        })
        // The parent has the report, so the file must never be read as still
        // waiting. The mark goes into the file because this process may not be
        // the one that retries: an in-memory list would forget on restart and
        // hand the same report over again.
        // A mark that throws and a mark that quietly answers `false` are the same
        // fact: the file cannot say the parent has this report. Both go to the
        // memory that stands in for the file.
        let marked = false
        let markingError = null
        try {
          marked = hub.markParkedReportDelivered(report.assignmentId) !== false
        } catch (error) {
          markingError = error
        }
        if (!marked) {
          deliveredParked.add(report.assignmentId)
          recordTickProblem(scoped, 'report/undeliverable-marker', {
            assignmentId: report.assignmentId,
            error: describeError(error),
            markingError: describeError(markingError ?? 'the copy could not be marked'),
          })
        }
      }
      parkNoted.delete(report.assignmentId)
    }
  }
  /**
   * What the host knows about one child. `true` alive, `false` gone, null when
   * this host exposes no such answer — the sweep treats null as unresponsive
   * rather than dead.
   */
  function hostChildIsLive(record) {
    const childId = record?.childId ?? record?.childSessionId ?? null
    if (!childId) return null
    const api = ctx.subagents
    try {
      if (typeof api?.isLive === 'function') {
        const verdict = api.isLive(childId)
        return verdict === true ? true : verdict === false ? false : null
      }
      const list = typeof api?.list === 'function' ? api.list() : null
      if (Array.isArray(list)) {
        const found = list.find(child => (child?.id ?? child?.sessionId) === childId)
        return found ? true : false
      }
    } catch { return null }
    return null
  }
  livenessTick.unref?.()
  const stopTicker = () => clearInterval(livenessTick)
  ctx.on('dispose', stopTicker)
  ctx.effect(() => stopTicker)

  scopedOn('subagent/end', info => {
    const report = textOf(info.lastAssistantMessage)
    const status = outcomeFromRun(info)
    // Settle before touching the task: the assignment record is the durable
    // fact, and settling exactly once is what keeps the report single.
    const settled = company.settleAssignment(eventChildId(info), {
      status,
      report: report || null,
      blocker: status === 'COMPLETED' ? null : `worker stopped: ${status}`,
      stopReason: info.stopReason ?? null,
    })
    if (settled) deliverAssignment(settled)
    const worker = workerForEvent(info)
    if (!worker) return
    if (worker.taskId) {
      const task = company.getTask(worker.taskId)
      if (task) {
        company.updateTask(worker.taskId, {
          status: 'REVIEW_REQUIRED',
          report: report || null,
          blocker: info.stopReason === 'completed' ? null : `worker stopped: ${info.stopReason}`,
        }, 'worker', worker.claimLock ?? null)
      }
    }
    company.release(worker.id, { status: info.stopReason })
    // The worker that answered for the stage no longer owns the card's lease;
    // hand it back before the flow claims the next stage.
    if (worker.taskId) company.releaseClaim(worker.taskId, worker.claimLock ?? undefined)
    company.logEvent('worker/report', { workerId: worker.id, taskId: worker.taskId, stopReason: info.stopReason, bytes: report.length }, 'worker')
    const finished = worker.taskId ? company.getTask(worker.taskId) : null
    const parent = ceoBySession.get(worker.sessionId) ?? null
    if (finished) void syncKanban(finished, parent, 'report')
    if (finished && parent) void advanceFlow(finished, report, parent, worker)
    selfReview(parent, info.stopReason !== 'completed')
    queueMicrotask(() => {
      void autoPump(worker.sessionId)
    })
  })

  // ------------------------------------------------------------- spawn helpers

  // Worker route: the owner decides once per session. With no explicit choice a
  // worker inherits the spawning agent's provider, model and reasoning effort,
  // which is what the harness does when agentOptions is omitted entirely.
  function explicitChoice(agent, override) {
    if (override && (override.provider || override.model)) {
      return { provider: override.provider ?? '', model: override.model ?? '', reasoningEffort: override.reasoningEffort ?? '' }
    }
    const policy = company.config.workerModelPolicy
    if (policy === 'inherit') return null
    if (policy === 'explicit') {
      const pinned = company.config.workerModel ?? {}
      // An explicit policy with nothing pinned is inheritance, not a silent
      // fall-through to the specialist's own model.
      if (pinned.provider || pinned.model) return { ...pinned, reasoningEffort: '' }
      return null
    }
    const own = agent?.model ?? {}
    if (own.provider || own.model) return { ...own }
    return null
  }

  function resolveModel(agent, override) {
    const choice = explicitChoice(agent, override)
    if (!choice) return { options: undefined, inherited: true, problem: null }
    if (company.config.freeOnly && !company.config.allowedProviders.includes(choice.provider)) {
      return {
        options: undefined,
        inherited: false,
        problem: `free-only mode: provider "${choice.provider || '(empty)'}" is not in the allowed provider list (${company.config.allowedProviders.join(', ') || 'empty'}). Name an allowed provider, or turn freeOnly off.`,
      }
    }
    return {
      options: {
        ...(choice.provider ? { provider: choice.provider } : {}),
        ...(choice.model ? { model: choice.model } : {}),
        ...(choice.reasoningEffort ? { reasoningEffort: choice.reasoningEffort } : {}),
      },
      inherited: false,
      problem: null,
    }
  }

  /**
   * The repository a worker's goal file belongs to: the workspace the agent's
   * cwd resolves to, never `process.cwd()`. An unresolved agent gets no file and
   * the writer skips with an event — writing into the wrong repository is worse
   * than writing nothing.
   */
  function goalRootOf(agent) {
    const workspace = workspaceOf(agent)
    if (!workspace) {
      hub.logEvent('goals/workspace-unresolved', { agentId: agent?.id ?? null }, 'plugin')
      return null
    }
    return repositoryRootOf(workspace.workspaceRoot)
  }

  /** A report that mentions talking on the pull request carries that URL. */
  /**
   * The pull request this report says it spoke on. A comment on another pull
   * request is not a comment on this card's change, so it does not count.
   */
  function prCommentOf(report, expected = null) {
    const match = String(report ?? '').match(/^[ \t>*_`~-]*PR-COMMENT:[ \t]*(https:\/\/\S+)/im)
    if (!match) return null
    const said = prNumberOf(match[1])
    if (expected !== null && said !== expected) return null
    return match[1]
  }

  async function startWorker(parentAgent, task, agent, signal, override) {
    const subagents = ctx.subagents
    // The automatic pump needs a parent agent for later spawns even when the
    // session-start hook has not run yet (tests, resumed processes).
    if (!ceoBySession.has(sessionIdOf(parentAgent))) ceoBySession.set(sessionIdOf(parentAgent), parentAgent)
    if (!subagents) throw new Error('the subagent service is unavailable; cannot start workers')
    // Nothing runs before the workspace can show what it is trying to achieve
    // — but a goal file that git would publish is worse than no goal file, so a
    // workspace whose exclude cannot be written gets none.
    if (company.config.goals?.enabled !== false) {
      const root = goalRootOf(agent)
      if (root === null) company.logEvent('goals/skipped', { agentId: agent?.id ?? null, reason: 'no workspace resolved for this agent' }, 'controller')
      else if (excludeGoals(root)) ensureGoalFile(root)
      else company.logEvent('goals/not-excluded', { root, reason: 'the repository could not be told to ignore goal files' }, 'controller')
    }
    const model = resolveModel(agent, override)
    if (model.problem) throw new Error(model.problem)
    // One spawn owns the task. A second Company over the same home (or a second
    // pump) reads the lease and refuses instead of starting a duplicate worker.
    const claimLock = `claim_${randomUUID().slice(0, 10)}`
    const claim = await company.claimTask(task.id, claimLock)
    if (claim !== true) {
      company.logEvent('worker/claim-denied', { taskId: task.id, reason: claim.reason }, 'controller')
      return { queued: true, claimDenied: true, reason: claim.reason, slots: company.availableSlots(), task }
    }
    const reservation = company.acquire({
      agentId: agent.id,
      agentName: agent.name,
      taskId: task.id,
      sessionId: sessionIdOf(parentAgent),
      claimLock,
      label: task.subject,
    })
    if (!reservation.ok) {
      company.releaseClaim(task.id, claimLock)
      return { queued: true, reason: reservation.reason, slots: reservation.slots, task }
    }
    // Ownership is written before the child exists: a host restart or a crash
    // between these lines still knows which session this assignment reports to.
    const assignment = company.openAssignment({
      taskId: task.id,
      cardId: task.kanbanCardId ?? null,
      parentSessionId: sessionIdOf(parentAgent),
      parentCeoId: parentAgent?.id ?? null,
      assignedAgentId: agent.id,
      assignedAgentName: agent.name,
      stage: task.flow?.stage ?? null,
      attempt: (task.attempts ?? 0) + 1,
      claimId: claimLock,
      workerId: reservation.worker.id,
    })
    company.updateTask(task.id, { status: 'RUNNING', assignee: agent.id, attempts: (task.attempts ?? 0) + 1 }, 'ceo')
    try {
      const started = await startWorkerChild(subagents, {
        provider: company.config.subagentProvider || 'spawn',
        label: task.subject.slice(0, 120),
        name: workerName(agent.id, task.id, (task.attempts ?? 0) + 1),
        prompt: [{ type: 'text', text: workerPrompt(company, agent, task) }],
        parent: parentAgent,
        ...hostSignal(signal, reason => company.logEvent('worker/signal-ignored', { reason, taskId: task.id }, 'controller')),
        delivery: 'parent',
        ...(model.options === undefined ? {} : { agentOptions: model.options }),
      })
      company.attachChild(reservation.worker.id, started.childId)
      company.attachAssignmentChild(assignment.assignmentId, started.childId, started.sessionId ?? null)
      // Durable outside the workspace store: a host event names the child, not
      // the store, and it may arrive after the worker was released.
      hub.rememberChild(started.childId, company.workspace)
      company.updateTask(task.id, { assignee: `${agent.id}:${started.childId}` }, 'ceo')
      // Bind the flow stage to the worker that actually runs it, so a report is
      // only ever consumed by the stage it was spawned for.
      const running = company.getTask(task.id)
      if (running?.flow?.enabled) {
        const spawned = { stage: running.flow.stage, round: running.flow.round, workerId: reservation.worker.id, childId: started.childId }
        company.updateTask(task.id, { flow: { ...running.flow, spawned } }, 'ceo')
      }
      company.logEvent('worker/spawned', { model: model.inherited ? 'inherit' : model.options, workerId: reservation.worker.id, agentId: agent.id, taskId: task.id, childId: started.childId }, 'ceo')
      return { queued: false, worker: reservation.worker, childId: started.childId, name: started.name, taskId: task.id }
    } catch (error) {
      company.releaseClaim(task.id, claimLock)
      company.release(reservation.worker.id, { status: 'failed' })
      // The child never started, but the assignment was opened before the
      // attempt: settle it so the CEO is told the start failed.
      const failed = company.settleAssignment({ assignmentId: assignment.assignmentId }, {
        status: 'FAILED',
        blocker: String(error?.message ?? error),
        report: String(error?.message ?? error),
        stopReason: 'error',
      })
      if (failed) deliverAssignment(failed)
      company.updateTask(task.id, { status: 'FAILED', blocker: String(error?.message ?? error) }, 'controller', claimLock)
      throw error
    }
  }

  async function autoPump(sessionId) {
    // The report that freed the slot carries the workspace it ran in, and the
    // microtask inherits that context: keep dispatching in the same store
    // rather than looking the session up again (a session record may be gone).
    if (storage.getStore()?.workspace) return autoPumpIn(sessionId)
    const workspace = hub.findBySession(sessionId)
    if (!workspace) {
      hub.logEvent('pump/workspace-unresolved', { sessionId }, 'controller')
      return
    }
    const scoped = hub.get(workspace)
    return storage.run(scopeOfCompany(scoped), () => autoPumpIn(sessionId))
  }

  async function autoPumpIn(sessionId) {
    if (company.availableSlots() === 0) return
    const task = company.nextQueued(sessionId ? { sessionId } : {})
    if (!task) return
    const agent = company.getAgent(task.assignee?.split(':')[0] ?? '') ?? company.getAgent('coder')
    const parent = ceoBySession.get(sessionId) ?? null
    if (!parent || !agent) return
    try {
      await startWorker(parent, task, agent, new AbortController().signal)
    } catch (error) {
      // The next CEO turn can retry; the task keeps its blocker, and the reason
      // is recorded so a stuck queue is diagnosable rather than silent.
      company.logEvent('pump/failed', { sessionId, taskId: task.id, error: String(error?.message ?? error) }, 'controller')
    }
  }

  /**
   * Whether the pull request carries a comment at all. The record on the card is
   * the normal path; this is the retroactive one for a comment posted outside a
   * report, so a card is never blocked on a fact GitHub can answer.
   */
  async function latestCommentOn(parent, pr, taskId) {
    try {
      const outcome = await ctx.tools.execute({
        calls: [{ type: 'tool-call', id: `director-comment-${randomUUID().slice(0, 8)}`, name: 'bash', arguments: JSON.stringify({ command: `gh pr view ${pr} --json comments,viewer` }) }],
        signal: parent?.signal,
        agent: parent,
      })
      const first = outcome?.results?.[0]?.result
      if (first?.isError) return { state: 'unknown', reason: textOf(first.content) || 'the host could not run gh' }
      const raw = typeof first?.value === 'string' ? first.value : typeof first?.value?.output === 'string' ? first.value.output : typeof first?.text === 'string' ? first.text : ''
      if (!raw) return { state: 'unknown', reason: 'gh answered nothing' }
      const parsed = JSON.parse(raw)
      if (!parsed || typeof parsed !== 'object') return { state: 'unknown', reason: 'gh answered no pull request' }
      const comments = Array.isArray(parsed.comments) ? parsed.comments : []
      // A comment is evidence only when it is the worker's own voice about this
      // card: the same account may also post reviews, so the author is not
      // enough — the note has to name the card it moved.
      const marker = new RegExp(`DIRECTOR-CARD:\\s*${taskId}\\b`)
      const mine = comments.filter(comment => comment?.author?.login && comment.author.login === parsed.viewer && typeof comment.body === 'string' && marker.test(comment.body))
      const url = mine.length ? mine[mine.length - 1]?.url : null
      if (typeof url === 'string' && prNumberOf(url) === pr) return { state: 'found', url }
      return { state: 'none' }
    } catch (error) {
      return { state: 'unknown', reason: error?.message ?? 'the lookup failed' }
    }
  }

  /**
   * Ask GitHub whether the pull request actually merged at the reported commit.
   * The claim proves a guarded merge command ran; this proves it succeeded, so a
   * merge that failed on a conflict or a protected branch cannot close the card.
   */
  async function verifyMerged(parent, pr, sha, pinned) {
    if (!parent || !Number.isInteger(pr)) return { ok: false, reason: 'no host context names the pull request' }
    try {
      const outcome = await ctx.tools.execute({
        calls: [{
          type: 'tool-call',
          id: `director-merge-${randomUUID()}`,
          name: 'bash',
          arguments: JSON.stringify({ command: `gh pr view ${pr} --json state,mergeCommit,headRefOid` }),
        }],
        signal: new AbortController().signal,
        agent: parent,
      })
      const first = outcome?.results?.[0]?.result
      if (first?.isError) return { ok: false, reason: textOf(first.content) || 'gh pr view failed' }
      const raw = first?.value ?? textOf(first?.content)
      const payload = typeof raw === 'string' ? JSON.parse(raw) : raw
      const oid = String(payload?.mergeCommit?.oid ?? payload?.mergeCommit ?? '')
      if (payload?.state !== 'MERGED') return { ok: false, reason: `the pull request is ${payload?.state ?? 'unknown'}, not MERGED` }
      const head = String(payload?.headRefOid ?? '')
      if (pinned && head && head.toLowerCase() !== String(pinned).toLowerCase()) {
        return { ok: false, reason: `the pull request merged from ${head}, not the reviewed ${pinned}` }
      }
      if (oid.toLowerCase() !== String(sha).toLowerCase()) return { ok: false, reason: `GitHub merged ${oid || 'nothing'}, the report says ${sha}` }
      return { ok: true, oid }
    } catch (error) {
      return { ok: false, reason: String(error?.message ?? error) }
    }
  }

  /**
   * Resolve a card that is waiting in Review from its own report.
   *
   * A card outside the stage machine reaches Review when its worker reports and
   * stays there until the CEO reads it. That makes an autonomous company depend
   * on a turn it should not need: the report already carries the verdict line,
   * so the same evidence the flow reads decides the card. The decision itself is
   * pure (see evidenceDecision); this adapter only writes it to the card and the
   * board.
   */
  async function resolveReviewEvidence(task, parent) {
    const decision = evidenceDecision(task)
    if (!decision) return
    // The receipt names the gate, not the worker: the worker reported, this
    // decides, and a later reader must be able to tell the two apart.
    const receipt = {
      from: 'REVIEW_REQUIRED',
      to: decision.status === 'COMPLETED' || decision.status === 'BLOCKED' ? null : decision.stage ?? decision.status,
      actor: 'evidence-gate',
      verdict: null,
      decision: decision.status === 'COMPLETED' ? 'completed'
        : decision.status === 'BLOCKED' ? 'blocked'
          : decision.status === 'QUEUED' ? 'advanced' : 'held',
      reason: decision.reason,
    }
    if (decision.status === 'QUEUED') {
      // The flow's own step supplied the repair stage and the round, so the
      // gate hands the card back exactly as the plan-driven path would.
      const flow = task.flow ?? {}
      company.updateTask(task.id, {
        status: 'QUEUED',
        blocker: null,
        subject: stageSubject(task.subject, decision.stage, decision.round),
        brief: stageBrief(task, { action: 'spawn', stage: decision.stage, round: decision.round }, decision.findings ?? []),
        findings: decision.findings ?? [],
        report: null,
        // No `enabled` is written: this card still has no stage machine, and
        // the gate is what decides its next report too.
        flow: {
          ...flow,
          stage: decision.stage,
          round: decision.round,
          history: [...(Array.isArray(flow.history) ? flow.history : []), { stage: decision.stage, verdict: 'fail', action: 'spawn', findings: decision.findings ?? [], at: new Date().toISOString() }].slice(-10),
        },
        transitions: () => receipt,
      }, 'evidence-gate')
    } else {
      company.updateTask(task.id, {
        status: decision.status,
        blocker: decision.status === 'REVIEW_REQUIRED' ? decision.reason : null,
        ...(decision.prUrl ? { prUrl: decision.prUrl } : {}),
        transitions: () => receipt,
      }, 'evidence-gate')
    }
    company.logEvent('flow/evidence-gate', { taskId: task.id, status: decision.status, reason: decision.reason }, 'evidence-gate')
    void syncKanban(company.getTask(task.id), parent, 'evidence-gate')
  }

  /**
   * One card walks the company flow: implement -> verify -> review. A failing
   * stage sends the same card back for repair, and the report's verdict line is
   * the only thing that decides it. Every step is mirrored on the board.
   */
  async function advanceFlow(task, report, parent, worker) {
    if (!task || !parent) return
    if (company.config.flow?.enabled === false || company.config.flow?.autoAdvance === false) return
    // A card without a stage machine is resolved from its report here; leaving
    // it in Review is the stall the gate exists to remove.
    if (task.flow?.enabled !== true) {
      await resolveReviewEvidence(task, parent)
      return
    }
    const flow = flowOf(task)
    // One report advances one stage, once. The card records the worker that was
    // spawned for the current stage, so a repeated end event for the same worker
    // is a duplicate to ignore rather than a second result to act on.
    const spawned = flow.spawned
    // The claim is the worker that owns this stage; the child id is the same
    // fact observed through another handle, so either one matching is enough.
    const mine = spawned && worker?.id && (spawned.workerId === worker.id || (spawned.childId && spawned.childId === worker.id))
    if (!mine) return
    // The report may request a move; this is the executor's receipt for the
    // move it actually made, or the refusal it made instead. A card is long
    // lived, so the receipt is bounded to the recent decisions (issue #21).
    // The entry is built here; updateTask appends it to the list that same
    // write stores, so the read and the append are one snapshot of the card.
    const transitionEntry = entry => ({
      from: flow.stage,
      to: null,
      // The executor makes every recorded decision, so the actor names the
      // decider. A worker's own verdict is already on the entry as `verdict`;
      // crediting the worker here would mix "who reported" with "who decided".
      actor: 'controller',
      verdict: null,
      ...entry,
    })
    // The report's evidence is read before its verdict is judged: a PASS is
    // worth what it can show. The entries are recorded on the card even when
    // the report is held, so what did run is not lost (issue #22).
    const evidence = parseEvidence(report, {
      stage: flow.stage,
      round: flow.round,
      // The worker runs in the session's workspace: the child is started without
      // its own cwd, so it inherits the parent's. Recording the plugin's state
      // directory here would name a workspace no command ran in.
      cwd: goalRootOf(parent),
      workerId: worker?.id ?? null,
      at: new Date().toISOString(),
    })
    const recordedEvidence = [...(Array.isArray(task.evidence) ? task.evidence : []), ...evidence.entries]
    if (evidence.entries.length > 0) company.updateTask(task.id, { evidence: recordedEvidence }, 'controller')
    if (evidence.errors.length > 0) {
      company.logEvent('flow/evidence-invalid', { taskId: task.id, stage: flow.stage, lines: evidence.errors.map(item => item.line) }, 'controller')
    }
    const currentStage = Array.isArray(flow.plan?.stages) ? flow.plan.stages.find(item => item?.id === flow.stage) ?? null : null
    const checkStage = flow.stage === 'verify' || flow.stage === 'review'
    // A specialist is registered under whatever id the owner gave it, so the
    // role name is resolved to that agent instead of assumed to be its id.
    const resolve = name => specialistFor(company.listAgents(), name) ?? company.getAgent(name)
    const checker = checkStage ? resolve(agentForStage(flow.stage))?.id : null
    const trusted = Boolean(checker) && String(task.assignee ?? '').split(':')[0] === checker
    // Without a verifier the card cannot ever be trusted, and re-spawning this
    // stage would loop forever. Stop it where a human can see why.
    if (checkStage && checker && checker === flow.owner) {
      const blocker = 'flow: the verifier is the implementer, so this card has no independent check'
      company.updateTask(task.id, {
        status: 'BLOCKED',
        blocker,
        transitions: () => transitionEntry({ actor: 'controller', decision: 'blocked', reason: blocker }),
      }, 'controller')
      void syncKanban(company.getTask(task.id), parent, 'flow')
      return
    }
    if (checkStage && !checker) {
      const blocker = 'flow: no QA specialist is registered to check this card'
      company.updateTask(task.id, {
        status: 'BLOCKED',
        blocker,
        transitions: () => transitionEntry({ actor: 'controller', decision: 'blocked', reason: blocker }),
      }, 'controller')
      void syncKanban(company.getTask(task.id), parent, 'flow')
      return
    }
    const verdict = parseVerdict(report)
    // A merge stage that failed never spent its claim, so drop it here instead
    // of leaving the retry blocked until the claim window closes.
    if (flow.stage === 'merge' && verdict.verdict === 'fail' && Number.isInteger(flow.allowancePr)) {
      clearClaim(company.dir.root, flow.allowancePr)
    }
    // The merge stage has no verdict line: its evidence is the MERGED commit.
    const merged = flow.stage === 'merge' ? mergeShaOf(report) : null
    let step = nextStep({ stage: flow.stage, verdict: verdict.verdict, round: flow.round, maxRounds: flow.maxRounds, trusted, plan: flow.plan, merged })
    const history = recorded(flow, {
      stage: flow.stage,
      verdict: verdict.verdict,
      action: step.action,
      findings: verdict.findings,
      at: new Date().toISOString(),
    })
    company.logEvent('flow/step', { taskId: task.id, stage: flow.stage, verdict: verdict.verdict, action: step.action, round: step.round, findings: verdict.findings.length, evidence: evidence.entries.length }, 'controller')
    // Every settle is a decision, so it carries its receipt. The decision
    // itself is unchanged: this records it, it does not gate it.
    const settle = (patch, entry) => company.updateTask(task.id, {
      flow: history,
      ...(entry ? { transitions: () => transitionEntry(entry) } : {}),
      ...patch,
    }, 'controller')
    // A sentence is not a gate: a PASS advances only when this report recorded
    // a command that ran and exited 0 for the stage it is closing. The merge
    // stage is excluded because its own gate is the MERGED commit, not a
    // verdict; completion checks the review evidence separately below.
    // A block the reader cannot finish is not evidence either: a PASS whose
    // bullets are half unreadable waits for a report that says what ran.
    if (verdict.verdict === 'pass' && evidence.errors.length > 0) {
      const blocker = `flow: stage "${flow.stage}" reported EVIDENCE line ${evidence.errors[0].line}, which cannot be read, so the card is waiting on evidence`
      settle(
        { status: 'REVIEW_REQUIRED', blocker },
        { actor: 'controller', decision: 'held', verdict: verdict.verdict, reason: blocker },
      )
      void syncKanban(company.getTask(task.id), parent, 'flow')
      return
    }
    if (verdict.verdict === 'pass' && currentStage?.gate !== 'merge' && passingEvidence(evidence.entries).length === 0) {
      const blocker = `flow: stage "${flow.stage}" reported PASS without a command that ran, so the card is waiting on evidence`
      settle(
        { status: 'REVIEW_REQUIRED', blocker },
        { actor: 'controller', decision: 'held', verdict: verdict.verdict, reason: blocker },
      )
      void syncKanban(company.getTask(task.id), parent, 'flow')
      return
    }
    if (step.action === 'hold') {
      const blocker = `flow held: ${verdict.reason}`
      settle(
        { status: 'REVIEW_REQUIRED', blocker },
        { actor: 'controller', decision: 'held', verdict: verdict.verdict, reason: blocker },
      )
      void syncKanban(company.getTask(task.id), parent, 'flow')
      return
    }
    if (step.action === 'blocked') {
      settle(
        { status: 'BLOCKED', blocker: step.reason },
        { decision: 'blocked', verdict: verdict.verdict, reason: step.reason },
      )
      void syncKanban(company.getTask(task.id), parent, 'flow')
      return
    }
    if (step.action === 'merge') {
      // A merge-stage report closes the card: the worker named the merge commit
      // after spending the allowance, and nothing follows it.
      if (step.complete) {
        // Done rests on the review stage's evidence, not on the MERGED sentence:
        // the last verdict gate before the merge must have recorded a command
        // that ran, otherwise the card is not closed (issue #22).
        const reviewed = reviewEvidence(recordedEvidence, flow.plan, flow.round)
        if (reviewed.length === 0) {
          const blocker = 'flow: the review stage recorded no passing evidence, so the card is not closed'
          settle({
            status: 'REVIEW_REQUIRED',
            blocker,
            flow: { ...history, spawned: null },
          }, { actor: 'controller', decision: 'held', verdict: verdict.verdict, reason: blocker })
          void syncKanban(company.getTask(task.id), parent, 'flow')
          return
        }
        // A MERGED line is a claim like any other. The allowance is the proof:
        // it only disappears when the guarded shell actually ran the merge, so
        // a fabricated line leaves the token behind and the card stays open.
        const mergedUrl = prUrlOf(report)
        const mergedPr = Number.isInteger(flow.allowancePr) ? flow.allowancePr : null
        const mergedSha = String(step.merged ?? '')
        // The merge is proven by GitHub, not by the attempt: any merge implies
        // the guard admitted it, and the claim only keeps two merges from
        // racing. A report without a pull request or a full sha cannot be
        // checked, so it is held rather than trusted.
        if (!mergedUrl || !Number.isInteger(mergedPr) || prNumberOf(mergedUrl) !== mergedPr || !/^[0-9a-f]{40}$/i.test(mergedSha)) {
          const blocker = "flow: the merge stage reported MERGED without naming this card's pull request and a full merge commit, so no merge is recorded"
          settle({
            status: 'REVIEW_REQUIRED',
            blocker,
            flow: { ...history, spawned: null },
          }, { actor: 'controller', decision: 'held', verdict: verdict.verdict, reason: blocker })
          void syncKanban(company.getTask(task.id), parent, 'flow')
          return
        }
        // The allowance is the proof this merge was reviewed: it is written by
        // the executor for this exact pull request and head, and it only leaves
        // the disk below, after GitHub confirms the merge. So a card cannot
        // close on a report whose merge was never admitted.
        if (!hasAllowance(company.dir.root, mergedPr)) {
          const blocker = 'flow: the merge stage reported MERGED but no allowance stands for this merge, so no merge is recorded'
          settle({
            status: 'REVIEW_REQUIRED',
            blocker,
            flow: { ...history, spawned: null },
          }, { actor: 'controller', decision: 'held', verdict: verdict.verdict, reason: blocker })
          void syncKanban(company.getTask(task.id), parent, 'flow')
          return
        }
        // GitHub says whether the merge landed, and at which commit. The
        // reviewed head is enforced server-side by `--match-head-commit`: gh
        // refuses the merge if the pull request's head moved after the review,
        // so the pinned head cannot be bypassed here.
        const verified = await verifyMerged(parent, mergedPr, mergedSha, flow.allowanceHeadSha)
        if (!verified.ok) {
          // The merge ran but cannot be proven. Drop the claim so the card is
          // not stuck behind it until the window closes.
          clearClaim(company.dir.root, mergedPr)
          const blocker = `flow: the merge could not be verified against GitHub (${verified.reason}), so the card is not closed`
          settle({
            status: 'REVIEW_REQUIRED',
            blocker,
            flow: { ...history, spawned: null },
          }, { actor: 'controller', decision: 'held', verdict: verdict.verdict, reason: blocker })
          void syncKanban(company.getTask(task.id), parent, 'flow')
          return
        }
        // GitHub confirmed the merge at the reviewed head, so the allowance is
        // spent now and a second merge cannot reuse it.
        consumeAllowance(company.dir.root, mergedPr)
        settle({
          status: 'COMPLETED',
          prUrl: mergedUrl,
          mergeCommit: verified.oid,
          blocker: null,
          flow: { ...history, spawned: null },
        }, { decision: 'completed', verdict: verdict.verdict, reason: `merged ${verified.oid}` })
        void syncKanban(company.getTask(task.id), parent, 'flow')
        return
      }
      // Review can only pass a card that pins both its pull request and the
      // head commit it reviewed; the allowance binds the shell to that head.
      const prUrl = prUrlOf(report) ?? task.prUrl ?? null
      if (!prUrl) {
        const blocker = 'flow: the review passed but the report names no pull request'
        settle({ status: 'BLOCKED', blocker, flow: { ...history, spawned: null } }, { actor: 'controller', decision: 'blocked', verdict: verdict.verdict, reason: blocker })
        void syncKanban(company.getTask(task.id), parent, 'flow')
        return
      }
      const headSha = headShaOf(report)
      if (!headSha) {
        const blocker = 'flow: the review passed but the report names no head commit'
        settle({ status: 'BLOCKED', blocker, flow: { ...history, spawned: null } }, { actor: 'controller', decision: 'blocked', verdict: verdict.verdict, reason: blocker })
        void syncKanban(company.getTask(task.id), parent, 'flow')
        return
      }
      if (!/^[0-9a-f]{40}$/i.test(headSha)) {
        const blocker = 'flow: the review passed but the head commit it names is not a full 40-character sha'
        settle({ status: 'BLOCKED', blocker, flow: { ...history, spawned: null } }, { actor: 'controller', decision: 'blocked', verdict: verdict.verdict, reason: blocker })
        void syncKanban(company.getTask(task.id), parent, 'flow')
        return
      }
      // A change that was never explained on the pull request is not ready to
      // merge: the reviewer has to hear what moved and why.
      const cardPr = prNumberOf(prUrl)
      let said = [prCommentOf(report, cardPr), task.prComment, ...(task.flow?.comments ?? [])]
        .find(url => url && (cardPr === null || prNumberOf(url) === cardPr)) ?? null
      let lookup = null
      if (!said && cardPr !== null) {
        // The card has no record, but the pull request may still carry the
        // discussion: ask GitHub instead of assuming it never happened.
        lookup = await latestCommentOn(parent, cardPr, task.id)
        if (lookup.state === 'found') {
          said = lookup.url
          company.updateTask(task.id, { prComment: said }, 'controller')
        }
      }
      if (!said) {
        // A failed lookup is not proof the worker stayed silent, and the two
        // have different fixes: one retries, the other has to be recorded.
        const blocker = lookup?.state === 'unknown'
          ? `flow: the pull-request comment could not be verified on GitHub (${lookup.reason ?? 'the lookup failed'}), so the card is not merged on a guess`
          : 'flow: the review passed but no pull-request comment was recorded, so the change was never explained to the reviewer'
        settle({ status: 'BLOCKED', blocker, flow: { ...history, spawned: null } }, { actor: 'controller', decision: 'blocked', verdict: verdict.verdict, reason: blocker })
        void syncKanban(company.getTask(task.id), parent, 'flow')
        return
      }
      const allowance = allowMerge({ dir: company.dir.root, prUrl, headSha })
      if (!allowance.ok) {
        const blocker = `flow: ${allowance.reason}`
        settle({ status: 'BLOCKED', blocker, flow: { ...history, spawned: null } }, { actor: 'controller', decision: 'blocked', verdict: verdict.verdict, reason: blocker })
        void syncKanban(company.getTask(task.id), parent, 'flow')
        return
      }
      // The merge stage runs through the same worker path as any other stage;
      // its brief tells it to re-check the pinned head before merging.
      step = { ...step, pr: prNumberOf(prUrl), prUrl, headSha }
    }
    const implementing = flow.owner ?? 'coder'
    const agent = resolve(agentForStage(step.stage, implementing)) ?? resolve(implementing)
    if (!agent) {
      const blocker = `no specialist registered for the ${step.stage} stage`
      settle({ status: 'BLOCKED', blocker }, { actor: 'controller', decision: 'blocked', verdict: verdict.verdict, reason: blocker })
      return
    }
    // The comment this report says it posted on the card's pull request, looked
    // up once so the record and the comment list can never disagree.
    const stageComment = prCommentOf(report, step.prUrl ? prNumberOf(step.prUrl) : prNumberOf(task.prUrl))
    const next = settle({
      status: 'PENDING',
      assignee: agent.id,
      subject: stageSubject(task.subject, step.stage, step.round),
      brief: stageBrief(task, step, verdict.findings),
      findings: verdict.findings,
      report: null,
      blocker: null,
      ...(stageComment ? { prComment: stageComment } : {}),
      ...(step.prUrl ? { prUrl: step.prUrl } : {}),
      // Cleared synchronously: a duplicate end event for the worker that just
      // reported must not find a claim it can match while the next stage starts.
      flow: {
        ...history,
        // Every comment any stage reported, so a review does not have to repeat
        // what the implementer already said on the pull request.
        ...(stageComment ? { comments: [...new Set([...(history.comments ?? []), stageComment])] } : {}),
        stage: step.stage,
        round: step.round,
        spawned: null,
        // The card remembers which PR its allowance was written for, so the
        // completion check can never be satisfied by another card's token.
        ...(Number.isInteger(step.pr) ? { allowancePr: step.pr } : {}),
        // The head the reviewer pinned, so completion can prove the pull
        // request still pointed at the checked commit when it merged.
        ...(typeof step.headSha === 'string' ? { allowanceHeadSha: step.headSha } : {}),
      },
    })
    // The stage records the worker that answers for it, and advanceFlow trusts
    // only that worker's report. Bind it from the worker that actually started,
    // and drop a claim that never got one, so a queued or failed start cannot
    // leave a stale claim behind.
    const rebind = (spawned, receipt) => {
      const current = company.getTask(task.id)
      company.updateTask(task.id, {
        flow: { ...flowOf(current), spawned },
        ...(receipt ? { transitions: receipt } : {}),
      }, 'controller')
    }
    try {
      const started = await startWorker(parent, next, agent, undefined, {})
      // The stage is reached once a worker - or a queue slot - exists for it,
      // and the receipt travels in the write that records that move, so the
      // decision and the state it describes are one snapshot. The merge stage
      // is a request to merge, not an advance to more work.
      const receipt = () => transitionEntry({
        decision: step.action === 'merge' ? 'merge' : 'advanced',
        to: step.stage,
        verdict: verdict.verdict,
        reason: step.reason ?? null,
      })
      if (started.queued) {
        // No worker exists yet, so nothing has advanced: the receipt belongs to
        // the start that finally binds a worker for this stage, never to the
        // queue write (a queued card can still fail to start).
        company.updateTask(task.id, { status: 'QUEUED', blocker: started.reason }, 'controller')
      } else if (started.worker?.id) {
        rebind({ stage: step.stage, round: step.round, workerId: started.worker.id, childId: started.childId }, receipt)
      }
    } catch (error) {
      // The next stage could not be started, so no advance happened: the card
      // stayed where it was and records only the refusal, naming the stage.
      const blocker = `the ${step.stage} stage could not start: ${String(error?.message ?? error)}`
      company.updateTask(task.id, {
        status: 'BLOCKED',
        blocker,
        transitions: () => transitionEntry({ actor: 'controller', decision: 'blocked', verdict: verdict.verdict, reason: blocker }),
      }, 'controller')
      rebind(null)
    }
    void syncKanban(company.getTask(task.id), parent, 'flow')
  }

  // -------------------------------------------------------------- model tools

  const tool = (definition) => {
    // The host refuses a reply it cannot round-trip through JSON. Project every
    // handler value once, here, so no tool can answer `undefined`, a Date or a
    // class instance again (issue #7).
    const execute = definition.execute
    if (typeof execute !== 'function') throw new TypeError(`tool "${definition.name}" has no execute function`)
    const register = (name, description) => ctx.tools.register({
      ...definition,
      name,
      description,
      async execute(args, exec) {
        // The single chokepoint: every Director tool runs against the store of
        // the workspace its caller belongs to. No scope means no answer.
        const scope = scopeOfCall(exec, args)
        if (!scope) {
          throw new WorkspaceIdentityError(`tool "${name}" needs a resolvable workspace for this session`, { tool: name })
        }
        return jsonSafe(await storage.run(scope, () => execute.call(definition, args, exec)))
      },
    })
    // The product is Sutra Orchestra; `director_*` stays as a deprecated alias for
    // one release so an operator's habits and a running session keep working.
    const LEGACY_PREFIX = 'director_'
    const PRIMARY_PREFIX = 'orchestra_'
    const primary = definition.name.startsWith(LEGACY_PREFIX)
      ? PRIMARY_PREFIX + definition.name.slice(LEGACY_PREFIX.length)
      : definition.name
    const disposals = [register(primary, primary === definition.name ? definition.description : definition.description.replace(/^Director\b/, 'Sutra Orchestra'))]
    if (primary !== definition.name) {
      disposals.push(register(definition.name, `Deprecated alias of ${primary}. ${definition.description}`))
    }
    return () => {
      for (const dispose of disposals) {
        try {
          dispose()
        } catch {
          // A tool disposal must not block the others.
        }
      }
    }
  }

  const disposers = []

  // A drag on the board is a status change, not decoration: the owner steers
  // from the card, so a column that disagrees with the record wins. A card in
  // "In Progress" asks for work to start rather than claiming a worker.
  const COLUMN_STATUS = [
    [/^todo$/i, 'QUEUED'],
    [/^in progress$/i, 'QUEUED'],
    [/^blocked$/i, 'BLOCKED'],
    [/^review$/i, 'REVIEW_REQUIRED'],
    [/^in pr$/i, 'PR_OPEN'],
    [/^done$/i, 'COMPLETED'],
    [/^cancelled$/i, 'CANCELLED'],
    [/^failed$/i, 'FAILED'],
  ]
  let reconciling = false

  /**
   * Take a column the owner dragged a card into and apply it to the task. A
   * running task keeps its own status: its column follows the worker, and a
   * stray drag must not orphan a live child.
   */
  async function reconcileBoard(parent, reason) {
    if (reconciling || company.config.kanban?.enabled === false || !parent) return []
    reconciling = true
    try {
      const value = await kanbanCall('kanban_get', {}, parent)
      const board = value?.board ?? value
      const titles = new Map((board?.columns ?? []).map(column => [column.id, column.title ?? column.name ?? '']))
      const cards = board?.cards ?? []
      const moved = []
      for (const task of company.listTasks()) {
        // A running task owns its column, and a finished one is history: a
        // stale card must never reopen work the record already closed. A card
        // waiting on review is a claim on a human decision, so a card left in
        // Todo must not drag it back into the queue either.
        if (!task.kanbanCardId || ['RUNNING', 'REVIEW_REQUIRED', 'PR_OPEN', 'COMPLETED', 'CANCELLED', 'FAILED'].includes(task.status)) continue
        const card = cards.find(item => item?.id === task.kanbanCardId)
        if (!card) continue
        const title = String(titles.get(card.columnId) ?? '').trim()
        const match = COLUMN_STATUS.find(([pattern]) => pattern.test(title))
        if (!match) continue
        const status = match[1]
        if (status === task.status) continue
        company.updateTask(task.id, {
          status,
          blocker: status === 'BLOCKED' ? (task.blocker ?? 'blocked on the board') : null,
        }, 'board')
        company.logEvent('kanban/board-moved', { taskId: task.id, cardId: task.kanbanCardId, from: task.status, to: status, column: title, reason }, 'board')
        moved.push({ taskId: task.id, from: task.status, to: status })
      }
      for (const item of moved) {
        const task = company.getTask(item.taskId)
        if (task) await syncKanban(task, parent, 'board')
      }
      return moved
    } catch (error) {
      company.logEvent('kanban/reconcile-failed', { reason: String(error?.message ?? error) }, 'board')
      return []
    } finally {
      reconciling = false
    }
  }

  disposers.push(tool({
    name: 'director_status',
    description: 'Read the live company state: worker limit, active and available slots, queue, tasks by status, roster, models and recent decisions. Use this before asking the owner anything about progress.',
    parameters: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: 'Limit tasks to one session id.' },
        tasks: { type: 'boolean', description: 'Include the task board (default true).' },
      },
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
    },
    async execute(args, exec) {
      // `status` is the CEO's periodic look at the company, so it is a natural
      // place to collect expired cards; the sweep throttles itself.
      await sweepTasks('status', exec?.agent ?? null)
      await reconcileBoard(exec?.agent ?? null, 'status')
      company.reconcileWorkers()
      const stats = company.stats()
      const result = {
        ...stats,
        agentsFull: company.listAgents(),
        tasks: args?.tasks === false ? [] : company.listTasks(args?.sessionId ? { sessionId: args.sessionId } : {}).slice(0, 200),
        memory: company.listMemory(),
        staleWorkers: company.staleWorkers(),
      }
      return result
    },
  }))

  disposers.push(tool({
    name: 'director_spawn',
    description: 'Assign a task to one specialist and start it, respecting the global worker limit. When the pool is full the task is queued and the reply says so; start queued work later with director_pump. This is the only supported way to create a worker.',
    parameters: {
      type: 'object',
      properties: {
        agent: { type: 'string', description: 'Specialist id from director_agents, e.g. coder, qa, architect.' },
        provider: { type: 'string', description: 'Optional provider for this worker only. Omit to inherit the session route (or follow workerModelPolicy).' },
        model: { type: 'string', description: 'Optional model id for this worker only, e.g. "deepseek-v4.1-flash". Omit to inherit the session route.' },
        reasoningEffort: { type: 'string', description: 'Optional reasoning effort for this worker only.' },
        task: { type: 'string', description: 'The full assignment: objective, context, constraints, files in scope and the expected deliverable.' },
        subject: { type: 'string', description: 'Short task title for the board.' },
        priority: { type: 'string', enum: ['high', 'normal', 'low'] },
        acceptance: { type: 'array', items: { type: 'string' }, description: 'Acceptance criteria the report must satisfy.' },
        files: { type: 'array', items: { type: 'string' }, description: 'Files this worker owns. Do not overlap with another running worker.' },
        projectId: { type: 'string', description: 'Project id for project memory (default: default).' },
        flow: { type: 'boolean', description: 'Run the company flow on this card: after the worker reports, the card advances to verify, then review, and a failing stage sends it back for repair, without further CEO turns. Default false; the chained stages always carry it.' },
      },
      required: ['agent', 'task'],
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
    },
    async execute(args, exec) {
      const agent = company.getAgent(args.agent)
      if (!agent) throw new Error(`unknown agent "${args.agent}"; call director_agents to list the roster`)
      if (!agent.enabled) throw new Error(`agent "${agent.id}" is disabled`)
      if (!exec.agent) throw new Error('director_spawn requires a live agent context')
      const task = company.addTask({
        subject: args.subject ?? String(args.task).slice(0, 80),
        description: args.task,
        assignee: agent.id,
        priority: args.priority ?? 'normal',
        acceptance: args.acceptance ?? [],
        files: args.files ?? [],
        projectId: args.projectId ?? 'default',
        sessionId: sessionIdOf(exec.agent),
        status: 'PENDING',
        ...(args.flow === true ? { flow: { enabled: true, stage: 'implement', round: 1, maxRounds: company.config.flow?.maxRounds ?? 3, owner: agent.id, plan: defaultPlan(), planErrors: [], spawned: { stage: 'implement', round: 1 } } } : {}),
      }, 'ceo')
      const started = await startWorker(exec.agent, task, agent, exec.signal, {
        provider: args.provider,
        model: args.model,
        reasoningEffort: args.reasoningEffort,
      })
      void syncKanban(company.getTask(task.id), exec.agent, 'spawn')
      if (started.queued) {
        // A claim held elsewhere is not this task's own queue position.
        if (!started.claimDenied) company.updateTask(task.id, { status: 'QUEUED', blocker: started.reason }, 'controller')
        return { queued: true, taskId: task.id, reason: started.reason, slots: started.slots, note: `Could not start (${started.reason}); the pool allows ${company.config.maxWorkers} workers and ${company.config.maxPerAgent} per agent. Call director_pump when a slot frees, or wait for the automatic pump.` }
      }
      // Only a task that actually started is written down: a queued or refused
      // card has no work to explain, and a goal line for it would be noise.
      if (company.config.goals?.enabled !== false) {
        const stored = company.getTask(task.id) ?? task
        const goalFile = recordGoal(goalRootOf(company.getAgent(stored.assignee) ?? agent), { subject: stored.subject, objective: stored.description, taskId: stored.id }, company.config.goals?.maxChars)
        if (goalFile) company.updateTask(task.id, { goalFile }, 'controller')
      }
      return { queued: false, taskId: task.id, workerId: started.worker.id, childId: started.childId, name: started.name, agent: agent.id, slots: company.availableSlots() }
    },
  }))

  disposers.push(tool({
    name: 'director_pump',
    description: 'Start the highest-priority queued task if a worker slot is free. Call this after a worker finishes or after raising the worker limit.',
    parameters: {
      type: 'object',
      properties: { sessionId: { type: 'string' }, limit: { type: 'number', description: 'How many queued tasks to try to start (default: fill all free slots).' } },
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
    },
    async execute(args, exec) {
      if (!exec.agent) throw new Error('director_pump requires a live agent context')
      // Pump runs after every worker finish, so the clock check keeps the
      // purge scan off the common path while still catching a quiet hour.
      await sweepTasks('pump', exec.agent)
      await reconcileBoard(exec.agent, 'pump')
      company.reconcileWorkers()
      const started = []
      const budget = Math.max(1, Math.min(8, Number(args?.limit ?? company.availableSlots())))
      for (let index = 0; index < budget; index += 1) {
        if (company.availableSlots() === 0) break
        const task = company.nextQueued(args?.sessionId ? { sessionId: args.sessionId } : {})
        if (!task) break
        const agent = company.getAgent(String(task.assignee ?? '').split(':')[0])
        if (!agent) {
          company.updateTask(task.id, { status: 'BLOCKED', blocker: 'assigned agent no longer exists' }, 'controller')
          continue
        }
        const result = await startWorker(exec.agent, task, agent, exec.signal)
        // A card that was queued in Todo must move to In Progress the moment
        // the pump starts it; the spawn-time sync saw it as pending.
        if (!result.queued) void syncKanban(company.getTask(task.id), exec.agent, 'pump')
        started.push(result.queued ? { taskId: task.id, queued: true, reason: result.reason } : { taskId: task.id, childId: result.childId })
        if (result.claimDenied) break
      }
      return { started, slots: company.availableSlots(), queued: company.stats().company.queued }
    },
  }))

  disposers.push(tool({
    name: 'director_task',
    description: 'Manage the task board: create, update, list or inspect tasks. Use statuses PENDING/QUEUED/ASSIGNED/RUNNING/BLOCKED/REVIEW_REQUIRED/COMPLETED/FAILED/CANCELLED. get also returns the card\'s every stage decision the executor recorded under transitions (from, to, actor, verdict, decision, reason) and the last ten of them as rendered lines under transitionsText.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['create', 'update', 'list', 'get'] },
        id: { type: 'string' },
        subject: { type: 'string' },
        description: { type: 'string' },
        assignee: { type: 'string' },
        priority: { type: 'string', enum: ['high', 'normal', 'low'] },
        status: { type: 'string' },
        dependencies: { type: 'array', items: { type: 'string' } },
        acceptance: { type: 'array', items: { type: 'string' } },
        files: { type: 'array', items: { type: 'string' } },
        report: { type: 'string' },
        blocker: { type: ['string', 'null'], description: 'Blocker text. Send null with status QUEUED to clear the blocker and the failure counter.' },
        sessionId: { type: 'string' },
      },
      required: ['action'],
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
    },
    async execute(args, exec) {
      if (args.action === 'list') return { tasks: company.listTasks(args.sessionId ? { sessionId: args.sessionId } : {}).slice(0, 200) }
      if (args.action === 'get') {
        const task = company.getTask(args.id)
        if (!task) throw new Error(`unknown task "${args.id}"`)
        // The operator asks "why is this card here": the rendered lines answer
        // it, while `transitions` keeps every stored record, so a reply that is
        // written back does not drop the records the rendered tail left out.
        return { ...task, transitions: task.transitions ?? [], transitionsText: latest(task.transitions, 10).map(describe) }
      }
      if (args.action === 'create') {
        if (!args.subject) throw new Error('create requires a subject')
        const task = company.addTask(args, 'ceo')
        void syncKanban(task, exec?.agent, 'create')
        return task
      }
      if (!args.id) throw new Error('update requires a task id')
      const { action, id, ...patch } = args
      const updated = company.updateTask(id, patch, 'ceo')
      if (patch.status) void syncKanban(updated, exec?.agent, 'status')
      if (patch.status === 'FAILED') selfReview(exec?.agent, true)
      return updated
    },
  }))

  disposers.push(tool({
    name: 'director_agents',
    description: 'Manage the specialist roster: list, get, create, update, clone, delete, enable or disable an agent. Agent souls, instructions, tools, permissions and models are editable here. The CEO is protected.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'get', 'create', 'update', 'clone', 'delete', 'enable', 'disable'] },
        id: { type: 'string' },
        name: { type: 'string' },
        role: { type: 'string' },
        department: { type: 'string' },
        description: { type: 'string' },
        identity: { type: 'string' },
        soul: { type: 'string' },
        instructions: { type: 'string' },
        toolsNote: { type: 'string' },
        tools: { type: 'array', items: { type: 'string' } },
        permissions: { type: 'object', additionalProperties: true },
        model: { type: 'object', additionalProperties: true },
        memory: { type: 'string' },
      },
      required: ['action'],
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
    },
    async execute(args) {
      const { action, id, ...patch } = args
      if (action === 'list') return { agents: company.listAgents() }
      if (action === 'get') {
        const agent = company.getAgent(id)
        if (!agent) throw new Error(`unknown agent "${id}"`)
        return agent
      }
      if (action === 'create') {
        if (!patch.name || !patch.role) throw new Error('create requires name and role')
        return company.createAgent({ ...patch, id: patch.id ?? agentName(patch.name) }, 'ceo')
      }
      if (action === 'clone') return company.cloneAgent(id, { name: patch.name }, 'ceo')
      if (action === 'delete') return company.deleteAgent(id, 'ceo')
      if (action === 'enable') return company.setAgentEnabled(id, true, 'ceo')
      if (action === 'disable') return company.setAgentEnabled(id, false, 'ceo')
      return company.updateAgent(id, patch, 'ceo')
    },
  }))

  /**
   * The company settings as the owner should read them: the stored shape plus
   * the effective `retentionHours`, with `retention.terminalAfterMs` reporting
   * the window the sweep actually uses so the two can never disagree.
   */
  function configView(config = company.config) {
    const hours = retentionHoursFrom(config)
    return {
      ...config,
      retentionHours: hours,
      retention: { ...config.retention, terminalAfterMs: terminalAfterMsFrom(config) },
    }
  }

  disposers.push(tool({
    name: 'director_config',
    description: 'Read or change company settings: worker limit, queue policy, merge policy, free-only mode, subagent provider, timeouts, GitHub and reviewer policy, approvals. Changes persist and apply immediately.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['get', 'set'] },
        patch: { type: 'object', additionalProperties: true },
      },
      required: ['action'],
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
    },
    async execute(args) {
      if (args.action === 'get') return configView()
      const patch = { ...(args.patch ?? {}) }
      // `retentionHours` is the owner-facing name and the retention block is
      // where the config merge persists it. An unsupported value falls back to
      // the default here too, so a set never stores a window the sweep would
      // silently reject.
      if (Object.hasOwn(patch, 'retentionHours')) {
        patch.retention = { ...(patch.retention ?? {}), hours: retentionHoursFrom({ retentionHours: patch.retentionHours }) }
        delete patch.retentionHours
      }
      return { config: configView(company.updateConfig(patch, 'ceo')), slots: company.availableSlots() }
    },
  }))

  disposers.push(tool({
    name: 'director_memory',
    description: 'Read or write company, CEO, project, agent or session memory. Scopes: company, ceo, project, agent, session.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['read', 'write', 'append', 'list'] },
        scope: { type: 'string', enum: ['company', 'ceo', 'project', 'agent', 'session'] },
        id: { type: 'string', description: 'Project id, agent id or session id for the scoped kinds.' },
        content: { type: 'string' },
      },
      required: ['action'],
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
    },
    async execute(args) {
      if (args.action === 'list') return { entries: company.listMemory() }
      if (!args.scope) throw new Error('scope is required')
      if (args.action === 'read') return { scope: args.scope, id: args.id ?? null, content: company.readMemory(args.scope, args.id) }
      if (args.action === 'write') return company.writeMemory(args.scope, args.id, args.content ?? '', 'ceo')
      return company.appendMemory(args.scope, args.id, args.content ?? '', 'ceo')
    },
  }))

  disposers.push(tool({
    name: 'director_kanban',
    description: 'Work with the workspace kanban board: read the board, create the Director columns, mirror tasks onto it, get a compact summary for agents, or move one card. `summary` returns counts and short card lines without notes; `move` moves a task card to its status column in one call. Every task Director starts is mirrored automatically unless kanban.enabled is false.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['board', 'columns', 'sync', 'summary', 'move'] },
        taskId: { type: 'string', description: 'Mirror one task, or the task whose card to move; omit to mirror every open task.' },
        status: { type: 'string', enum: ['PENDING', 'QUEUED', 'ASSIGNED', 'RUNNING', 'BLOCKED', 'REVIEW_REQUIRED', 'PR_OPEN', 'COMPLETED', 'CANCELLED', 'FAILED'], description: 'The canonical task status whose column receives the card (action move).' },
        limit: { type: 'number', description: 'Maximum tasks to mirror when taskId is omitted (default 20).' },
      },
      required: ['action'],
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
    },
    async execute(args, exec) {
      kanbanAgent = exec?.agent ?? kanbanAgent
      rememberBoardAgent(kanbanAgent)
      if (!kanbanAgent) throw new Error('director_kanban requires a live agent context')
      if (args.action === 'summary') {
        return summarizeBoard(await kanban.board(true, kanbanAgent), { tasks: company.listTasks() })
      }
      if (args.action === 'move') {
        const task = company.getTask(args.taskId)
        if (!task) throw new Error(`unknown task "${args.taskId}"`)
        return kanban.moveTaskCard(task, args.status, kanbanAgent)
      }
      if (args.action === 'columns') {
        const ids = await kanban.ensureColumns(true, kanbanAgent)
        return { columns: [...ids].map(([title, id]) => ({ title, id })) }
      }
      if (args.action === 'board') {
        const board = await kanban.board(true, kanbanAgent)
        const columns = parseBoard(board).map(column => ({
          id: column.id,
          title: column.title,
          cards: typeof column.cards === 'number' ? column.cards : Array.isArray(column.cards) ? column.cards.length : 0,
        }))
        return { boardTitle: company.config.kanban?.boardTitle ?? 'Director', columns }
      }
      if (args.taskId) {
        const task = company.getTask(args.taskId)
        if (!task) throw new Error(`unknown task "${args.taskId}"`)
        return { synced: await syncKanban(task, kanbanAgent, 'manual') }
      }
      // A finished card is settled, but a cancelled or failed one still has to
      // move: leaving it out of the sweep left it sitting in Todo forever.
      const open = company.listTasks().filter(task => task.status !== 'COMPLETED').slice(0, args.limit ?? 20)
      const results = []
      for (const task of open) results.push({ taskId: task.id, link: await syncKanban(task, kanbanAgent, 'manual') })
      return { synced: results.filter(item => item.link).length, results }
    },
  }))

  disposers.push(tool({
    name: 'director_improve',
    description: 'Self-improvement ledger: list, propose, apply, reject, revert or review improvements to the company itself. Lessons are applied automatically; anything that changes an agent or company policy stays a proposal unless applied.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'propose', 'apply', 'reject', 'revert', 'review'] },
        id: { type: 'string' },
        kind: { type: 'string', enum: ['lesson', 'agent', 'config'] },
        title: { type: 'string' },
        rationale: { type: 'string' },
        patch: { type: 'object', additionalProperties: true },
        reason: { type: 'string' },
      },
      required: ['action'],
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
    },
    async execute(args, exec) {
      if (args.action === 'list') return { improvements: improver.list() }
      if (args.action === 'review') return { created: improver.review('ceo') }
      if (args.action === 'propose') {
        if (!args.kind || !args.title) throw new Error('propose requires kind and title')
        return improver.propose({ kind: args.kind, title: args.title, rationale: args.rationale, patch: args.patch ?? {} }, 'ceo')
      }
      if (!args.id) throw new Error(`${args.action} requires an id`)
      if (args.action === 'apply') return improver.apply(args.id, 'ceo')
      if (args.action === 'reject') return improver.reject(args.id, args.reason ?? '')
      return improver.revert(args.id, 'ceo')
    },
  }))

  // ---------------------------------------------------------------- guardrail

  ctx.tools.guard(exec => {
    const settings = configFor(exec?.agent ?? exec?.session ?? null)
    if (!settings.enforceGlobalSpawn) return undefined
    if (!RAW_SPAWN_TOOLS.has(exec.name)) return undefined
    return {
      reason: `Director enforces a global worker pool of ${settings.maxWorkers}. "${exec.name}" cannot create agents here; use director_spawn so the limit, queue and reporting stay authoritative.`,
      info: { code: 'DIRECTOR_WORKER_POOL' },
    }
  })

  // Shell-level policy: the company owns the merge gate and the default branch,
  // so a session cannot talk its way past either one with a command. A merge
  // needs the single-use allowance the executor wrote for that exact pull
  // request, and no session may push straight to the default branch.
  const SHELL_TOOLS = new Set(['bash', 'shell', 'terminal', 'run_terminal_cmd'])

  ctx.tools.guard(exec => {
    if (!SHELL_TOOLS.has(exec.name)) return undefined
    const command = typeof exec.arguments?.command === 'string' ? exec.arguments.command : ''
    if (!command) return undefined
    // The merge allowance is written beside the company store that governs
    // this call, so one workspace can never spend another's allowance.
    const scoped = scopeOfCall(exec, null)?.company ?? null
    const settings = scoped?.config ?? { ...DEFAULT_CONFIG, ...hub.defaults }
    if (/\bgh\s+pr\s+merge\b/.test(command)) {
      if (settings.mergePolicy === 'never') {
        return {
          reason: 'Director merge policy is "never": this company does not merge pull requests automatically or on request.',
          info: { code: 'DIRECTOR_MERGE_POLICY' },
        }
      }
      if (!scoped) {
        return {
          reason:
            'Director cannot tell which workspace this merge belongs to, so it will not spend any merge allowance. Run the merge from a session bound to the repository.',
          info: { code: 'DIRECTOR_WORKSPACE_UNRESOLVED' },
        }
      }
      const taken = claimAllowance({ dir: scoped.dir.root, command })
      if (!taken.ok) {
        return { reason: taken.reason, info: { code: 'DIRECTOR_MERGE_ALLOWANCE' } }
      }
    }
    if (/\bgit\s+push\b[^\n]*\b(main|master)\b/.test(command) && !settings.allowDirectPush) {
      return {
        reason: 'Director refuses a direct push to the default branch. Work on a branch and open a pull request; set allowDirectPush only for an authorised emergency.',
        info: { code: 'DIRECTOR_PROTECTED_BRANCH' },
      }
    }
    return undefined
  })

  // ------------------------------------------------------------- control center

  // ------------------------------------------------------------ board snapshot

  const BOARD_STALE_MS = 300_000
  const boardCardsOf = value => {
    if (!value || typeof value !== 'object') return []
    const board = Array.isArray(value.cards) ? value : value.board
    return Array.isArray(board?.cards) ? board.cards : []
  }
  const boardColumnsOf = value => {
    if (!value || typeof value !== 'object') return []
    const columns = Array.isArray(value.columns) ? value.columns : value.board?.columns
    return Array.isArray(columns) ? columns : []
  }
  const directorTaskIdOf = card => {
    if (typeof card.note !== 'string') return null
    const match = /\*\*Director task\*\*\s+`([^`]+)`/.exec(card.note)
    return match ? match[1] : null
  }
  const isoMs = value => {
    if (typeof value !== 'string' || !value) return null
    const ms = Date.parse(value)
    return Number.isFinite(ms) ? ms : null
  }
  const elapsedOf = (card, now) => {
    const started = isoMs(card.startedAt)
    if (started === null) return null
    const finished = isoMs(card.finishedAt)
    const end = finished === null ? now : finished
    return end >= started ? end - started : null
  }
  const boardCardView = (card, tasks, now, inProgressId) => {
    const task = tasks.get(directorTaskIdOf(card))
    const assignee = typeof task?.assignee === 'string' ? task.assignee : ''
    const [agentPart, workerPart] = assignee.includes(':') ? assignee.split(':', 2) : [assignee, null]
    const lastBeat = isoMs(card.lastHeartbeatAt) ?? isoMs(card.startedAt)
    return {
      id: card.id,
      title: card.title,
      columnId: card.columnId,
      agentId: card.agentId ?? (agentPart || null),
      workerId: card.workerId ?? (workerPart || null),
      startedAt: card.startedAt ?? null,
      lastHeartbeatAt: card.lastHeartbeatAt ?? null,
      elapsedMs: elapsedOf(card, now),
      // Only a card someone is supposed to be working on can be stale: a card
      // that never started has no clock to fall behind.
      stale: card.columnId === inProgressId && lastBeat !== null && now - lastBeat > BOARD_STALE_MS,
      priority: card.priority ?? null,
      prUrl: typeof task?.prUrl === 'string' ? task.prUrl : null,
      comments: Array.isArray(card.comments)
        ? card.comments.map(comment => ({ content: comment.content, createdAt: comment.createdAt }))
        : [],
    }
  }
  /**
   * The Director board as the panel reads it: the seven workflow columns in
   * order, each card carrying its worker, its clock and its staleness. A
   * missing column is created once, so the panel never shows a partial board.
   */
  // The workflow columns in the order the panel draws them. A read must not
  // create one: a GET that writes turns every refresh into a board mutation,
  // and the first sync is the step that bootstraps an empty board.
  const BOARD_COLUMNS = ['Todo', 'In Progress', 'Blocked', 'Review', 'in PR', 'Done', 'Cancelled', 'Failed']

  async function directorBoard(agent) {
    // The route reads with the session that asked. The read is scoped to that
    // agent and never overwrites the shared tool context, so a GET cannot steer
    // the next sync.
    const value = await kanban.board(true, agent)
    const columns = boardColumnsOf(value)
    const cards = boardCardsOf(value)
    const tasks = new Map(company.listTasks().map(task => [task.id, task]))
    const now = Date.now()
    const titleOf = column => String(column.title).toLowerCase()
    const inProgress = columns.find(column => titleOf(column) === 'in progress')
    return {
      ok: true,
      columns: BOARD_COLUMNS.map((title, order) => {
        const column = columns.find(item => titleOf(item) === title.toLowerCase())
        return {
          id: column?.id ?? null,
          title,
          order,
          cards: column ? cards.filter(card => card.columnId === column.id).map(card => boardCardView(card, tasks, now, inProgress?.id)) : [],
        }
      }),
      fetchedAt: new Date(now).toISOString(),
    }
  }

  // Every route below hangs off this prefix, and the panel asks for the same
  // base: the board endpoint must never carry a path of its own.
  const API_PREFIX = '/sutra-orchestra/api'
  const API_ROUTE = new RegExp('^' + API_PREFIX.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '/?')

  const routeInWorkspace = async (req, res) => {
    try {
      if (!localRequest(req)) return json(res, 403, { ok: false, error: 'this route answers the local host only' })
      const url = new URL(req.url ?? '/', 'http://localhost')
      const path = url.pathname.replace(API_ROUTE, '')
      if (req.method === 'GET' && (path === 'state' || path === '')) {
        return json(res, 200, {
          stats: company.stats(),
          agents: company.listAgents(),
          tasks: company.listTasks().slice(0, 300),
          memory: company.listMemory(),
          config: company.config,
          events: company.listEvents(80),
          kanban: {
            enabled: company.config.kanban?.enabled !== false,
            boardTitle: company.config.kanban?.boardTitle ?? 'Director',
            synced: company.listEvents(200).filter(event => event.type === 'kanban/synced').length,
            failed: company.listEvents(200).filter(event => event.type === 'kanban/failed').length,
          },
          improvements: improver.list().slice(-50),
          sessions: existsSync(company.dir.sessions) ? company.dir.sessions : null,
          home: company.home,
        })
      }
      if (req.method === 'GET' && path === 'board') {
        const boardAgent = boardAgentFor(req)
        if (!boardAgent) {
          const refusal = boardRefusal(req)
          return json(res, refusal.status, refusal.body)
        }
        try {
          return json(res, 200, await directorBoard(boardAgent))
        } catch (error) {
          // The panel polls this every fifteen seconds: one malformed card must
          // answer an error the panel can render, not a 500 it cannot read.
          return json(res, 400, { ok: false, error: String(error?.message ?? error) })
        }
      }
      // The board is the place work is moved by hand, so the same three
      // actions the panel offers are available over the API: move a card,
      // comment on it, and ask the mirror to catch up. Each answers with the
      // board the panel will render next, so a client never guesses.
      if (req.method === 'POST' && path === 'board/move') {
        const body = await readBody(req)
        const cardId = typeof body.cardId === 'string' ? body.cardId.trim() : ''
        const wanted = String(body.column ?? '').trim()
        if (!cardId || !wanted) return json(res, 400, { ok: false, error: 'board/move needs { cardId, column }' })
        // A malformed request is answered before the session is resolved: the
        // payload is wrong whichever board it was aimed at.
        const boardAgent = boardAgentFor(req)
        if (!boardAgent) {
          const refusal = boardRefusal(req)
          return json(res, refusal.status, refusal.body)
        }
        try {
          const value = await kanban.board(true, boardAgent)
          const columns = boardColumnsOf(value)
          const cards = boardCardsOf(value)
          const meant = wanted.toLowerCase()
          const column = columns.find(item => String(item.id) === wanted) ?? columns.find(item => String(item.title).trim().toLowerCase() === meant)
          if (!column) {
            return json(res, 400, { ok: false, error: `unknown column "${wanted}"`, columns: columns.map(item => item.title) })
          }
          // Both refusals are answered before the move: a card that is not on
          // the board, and a column that is not on it, are request errors and
          // must not reach the tool as guesses.
          if (!cards.some(card => String(card.id) === cardId)) {
            return json(res, 400, { ok: false, error: `unknown card "${cardId}"` })
          }
          await kanbanCall('kanban_move_card', { cardId, columnId: column.id }, boardAgent)
          // The card has moved by this point: a reconcile failure is logged by
          // reconcileBoard and must not turn a completed move into a 400.
          await reconcileBoard(boardAgent, 'board-move')
          return json(res, 200, { ok: true, column: column.title, board: await directorBoard(boardAgent) })
        } catch (error) {
          return json(res, 400, { ok: false, error: String(error?.message ?? error) })
        }
      }
      if (req.method === 'POST' && path === 'board/comment') {
        const body = await readBody(req)
        const cardId = typeof body.cardId === 'string' ? body.cardId.trim() : ''
        const text = typeof body.text === 'string' ? body.text.trim() : ''
        if (!cardId || !text) return json(res, 400, { ok: false, error: 'board/comment needs { cardId, text }' })
        if (text.length > 2000) return json(res, 400, { ok: false, error: 'a card comment is limited to 2000 characters' })
        const boardAgent = boardAgentFor(req)
        if (!boardAgent) {
          const refusal = boardRefusal(req)
          return json(res, refusal.status, refusal.body)
        }
        try {
          await kanbanCall('kanban_add_comment', { id: cardId, content: text }, boardAgent)
          return json(res, 200, { ok: true, board: await directorBoard(boardAgent) })
        } catch (error) {
          return json(res, 400, { ok: false, error: String(error?.message ?? error) })
        }
      }
      if (req.method === 'POST' && path === 'board/sync') {
        const boardAgent = boardAgentFor(req)
        if (!boardAgent) {
          const refusal = boardRefusal(req)
          return json(res, refusal.status, refusal.body)
        }
        try {
          // A board sync is a catch-up, not a migration: bound the batch so a
          // request can never run for an unbounded time, and say what was left.
          const SYNC_BATCH = 200
          const candidates = company.listTasks().filter(task => !['COMPLETED', 'CANCELLED', 'FAILED'].includes(task.status))
          const open = candidates.slice(0, SYNC_BATCH)
          const remaining = candidates.length - open.length
          // One broken mirror must not abandon the cards after it: the count
          // of failures belongs in the answer, not in an exception.
          const failed = []
          for (const task of open) {
            try {
              await syncKanban(task, boardAgent, 'board-sync')
            } catch (error) {
              failed.push({ taskId: task.id, reason: String(error?.message ?? error) })
            }
          }
          await reconcileBoard(boardAgent, 'board-sync')
          return json(res, 200, { ok: failed.length === 0, synced: open.length - failed.length, failed, remaining, board: await directorBoard(boardAgent) })
        } catch (error) {
          return json(res, 400, { ok: false, error: String(error?.message ?? error) })
        }
      }
      if (req.method === 'POST' && path === 'config') {
        const body = await readBody(req)
        return json(res, 200, { ok: true, config: company.updateConfig(body.patch ?? body, 'owner') })
      }
      if (req.method === 'POST' && path === 'agents') {
        const body = await readBody(req)
        const action = body.action ?? 'update'
        if (action === 'create') return json(res, 200, { ok: true, agent: company.createAgent(body.agent ?? body, 'owner') })
        if (action === 'clone') return json(res, 200, { ok: true, agent: company.cloneAgent(body.id, { name: body.name }, 'owner') })
        if (action === 'delete') return json(res, 200, { ok: true, ...company.deleteAgent(body.id, 'owner') })
        if (action === 'enable' || action === 'disable') return json(res, 200, { ok: true, agent: company.setAgentEnabled(body.id, action === 'enable', 'owner') })
        return json(res, 200, { ok: true, agent: company.updateAgent(body.id, body.patch ?? body.agent ?? {}, 'owner') })
      }
      if (req.method === 'POST' && path === 'memory') {
        const body = await readBody(req)
        if (body.action === 'write') return json(res, 200, { ok: true, ...company.writeMemory(body.scope, body.id, body.content ?? '', 'owner') })
        if (body.action === 'append') return json(res, 200, { ok: true, ...company.appendMemory(body.scope, body.id, body.content ?? '', 'owner') })
        return json(res, 200, { ok: true, content: company.readMemory(body.scope, body.id) })
      }
      if (req.method === 'POST' && path === 'tasks') {
        const body = await readBody(req)
        if (body.action === 'create') return json(res, 200, { ok: true, task: company.addTask(body.task ?? body, 'owner') })
        return json(res, 200, { ok: true, task: company.updateTask(body.id, body.patch ?? {}, 'owner') })
      }
      if (req.method === 'POST' && path === 'kanban') {
        const body = await readBody(req)
        if (body.action !== 'sync') return json(res, 400, { ok: false, error: 'only action=sync is supported' })
        const agent = boardAgentFor(req)
        if (!agent) {
          const refusal = boardRefusal(req)
          return json(res, refusal.status, refusal.body)
        }
        const open = company.listTasks().filter(task => task.status !== 'COMPLETED' && task.status !== 'CANCELLED').slice(0, body.limit ?? 20)
        let synced = 0
        for (const task of open) if (await syncKanban(task, agent, 'owner')) synced += 1
        return json(res, 200, { ok: true, synced, attempted: open.length })
      }
      if (req.method === 'POST' && path === 'improve') {
        const body = await readBody(req)
        if (body.action === 'list') return json(res, 200, { ok: true, improvements: improver.list() })
        if (body.action === 'review') return json(res, 200, { ok: true, created: improver.review('owner') })
        if (!body.id) return json(res, 400, { ok: false, error: `${body.action} requires an id` })
        if (body.action === 'apply') return json(res, 200, { ok: true, improvement: improver.apply(body.id, 'owner') })
        if (body.action === 'reject') return json(res, 200, { ok: true, improvement: improver.reject(body.id, body.reason ?? '') })
        if (body.action === 'revert') return json(res, 200, { ok: true, improvement: improver.revert(body.id, 'owner') })
        return json(res, 400, { ok: false, error: `unknown improve action "${body.action}"` })
      }
      return json(res, 404, { ok: false, error: `unknown Director endpoint "${path}"` })
    } catch (error) {
      return json(res, 400, { ok: false, error: String(error?.message ?? error) })
    }
  }

  // The panel is a view onto one workspace: the session header picks it, and a
  // request that cannot be placed is refused instead of reading another folder.
  const route = async (req, res) => {
    const agent = boardAgentFor(req) ?? kanbanAgent ?? null
    const scope = agent ? scopeOf(agent) : null
    if (!scope) {
      // No agent at all is the ordinary "no Director turn opened yet" case, so
      // the panel is told that instead of a workspace error it cannot act on.
      if (!agent) {
        const refusal = boardRefusal(req)
        return json(res, refusal.status, { ok: false, ...refusal.body })
      }
      return json(res, 409, {
        ok: false,
        error: 'workspace-unresolved',
        message: 'this request is not bound to a workspace yet; open the panel from a session',
      })
    }
    return storage.run(scope, () => routeInWorkspace(req, res))
  }

  ctx.effect(() => ctx.webServer.register({
    kind: 'prefix',
    path: API_PREFIX,
    handler: (req, res) => { void route(req, res) },
  }), 'sutra-orchestra: control center api')

  ctx.effect(() => () => {
    for (const dispose of disposers) {
      try {
        dispose()
      } catch {
        // A failed tool disposal must not block plugin unload.
      }
    }
    // The disposer runs with no agent, so each workspace logs its own unload;
    // a single scoped call would throw once the hub knows two workspaces.
    for (const scoped of hub.list()) {
      try {
        storage.run(scopeOfCompany(scoped), () => scoped.logEvent('plugin/unloaded', {}, 'plugin'))
      } catch {
        // A workspace that cannot be scoped must not block the unload.
      }
    }
  }, 'dsh-director: tools')

  // Start the retirement clock with the plugin. No agent context exists at
  // startup, so a mirrored card is only deleted once a later pump/status
  // supplies one; the record is still purged now, and the sweep is not
  // repeated thanks to the persisted clock.
  // The sweep is async: it must settle inside its own scope, otherwise every
  // company.* access after the first await escapes the workspace context.
  void (async () => {
    for (const scoped of hub.list()) {
      try {
        await storage.run(scopeOfCompany(scoped), () => sweepTasks('startup'))
      } catch (error) {
        scoped.logEvent('purge/failed', { reason: 'startup', error: String(error?.message ?? error) }, 'plugin')
      }
    }
  })()

  return {
    company,
    hub,
    home: hub.root,
    randomId: () => randomUUID(),
  }
}
