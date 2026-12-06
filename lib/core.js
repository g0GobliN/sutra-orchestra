/**
 * Director company core: persistent configuration, specialist roster,
 * task board, worker slots and event log.
 *
 * The class is deliberately free of Harness imports so it can be unit-tested
 * with plain Node and reused by the host plugin.
 */
import { mkdirSync, readFileSync, writeFileSync, existsSync, renameSync, readdirSync, unlinkSync, appendFileSync, cpSync, rmSync } from 'node:fs'
import { writeFile as writeFileAsync } from 'node:fs/promises'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { randomUUID } from 'node:crypto'
import { PURGE_IDLE_AFTER_MS, PURGE_SWEEP_EVERY_MS, PURGE_TERMINAL_AFTER_MS } from './retention.js'
import { normaliseList as normaliseTransitions, record as recordTransition } from './transitions.js'
import { WorkspaceIdentityError } from './workspace.js'

export const CONFIG_VERSION = 1
export const STATE_VERSION = 1

/**
 * Terminal outcomes a child assignment can report. They stay distinct because
 * the CEO acts on them differently: a released slot with COMPLETED work is not
 * the same fact as a child that lost its host process.
 */
export const ASSIGNMENT_OUTCOMES = Object.freeze([
  'COMPLETED',
  'FAILED',
  'CRASHED',
  'TIMED_OUT',
  'CANCELLED',
  'BLOCKED',
  'WORKER_LOST',
  'UNRESPONSIVE',
  'WAITING_EXTERNAL',
])

/** Outcomes that mean the host lost the child instead of the child answering. */
export const LOST_ASSIGNMENT_OUTCOMES = Object.freeze(['WORKER_LOST', 'UNRESPONSIVE'])

export const DEFAULT_CONFIG = Object.freeze({
  version: CONFIG_VERSION,
  maxWorkers: 2,
  // A pool slot is not the only limit: one specialist at a time by default.
  maxPerAgent: 1,
  enforceGlobalSpawn: true,
  subagentProvider: 'spawn',
  ceoEnabled: true,
  ceoModel: null,
  defaultModel: null,
  queuePolicy: 'priority-fifo',
  taskTimeoutMs: 1_800_000,
  staleAfterMs: 300_000,
  failureLimit: 2,
  claimTtlMs: 300_000,
  mergePolicy: 'manual',
  // Goal tracking and the pull-request voice are on unless the owner turns
  // them off: a run without a goal file or a silent push is not a company run.
  goals: { enabled: true, maxChars: 20000 },
  // Workers run on the session's own route unless the owner names another one.
  // 'ask'      — the CEO asks the owner once per session, then remembers it.
  // 'inherit'  — always the parent's provider/model/effort (no override passed).
  // 'explicit' — always workerModel below.
  workerModelPolicy: 'ask',
  workerModel: { provider: '', model: '' },
  freeOnly: true,
  allowDirectPush: false,
  allowedProviders: [],
  sessionIsolation: true,
  memoryRetentionDays: 90,
  // The task store may not grow forever. Terminal cards go after two quiet
  // days, abandoned cards after four, and the sweep itself is throttled so a
  // pump/status call does not scan the store on every turn (issue #46).
  retention: {
    enabled: true,
    terminalAfterMs: PURGE_TERMINAL_AFTER_MS,
    staleAfterMs: PURGE_IDLE_AFTER_MS,
    sweepEveryMs: PURGE_SWEEP_EVERY_MS,
  },
  github: { enabled: false, remote: 'origin', baseBranch: 'main', push: true, openPr: true },
  reviewer: { enabled: true, command: 'pr-check', required: true, blockOnFindings: true },
  notifications: { progress: true },
  kanban: { enabled: true, boardTitle: 'Director', syncComments: true, cacheMs: 60000 },
  // Company flow: one card walks implement -> verify -> review, and a failing
  // stage sends it back for repair until maxRounds, then blocks it.
  flow: { enabled: true, maxRounds: 3, autoAdvance: true },
  merge: { strategy: 'squash', deleteBranch: true },
  selfImprove: {
    enabled: true,
    autoApplyLessons: true,
    autoApplyAgentMemory: true,
    maxWorkerCeiling: 8,
    maxOpen: 20,
    reviewStaleMs: 86_400_000,
    reviewEveryReports: 5,
  },
  approvals: {
    merge: false,
    push: false,
    deploy: true,
    destructive: true,
    credentials: true,
  },
})

export const SYSTEM_AGENT_IDS = Object.freeze(['ceo'])

export const DEFAULT_AGENTS = Object.freeze([
  {
    id: 'ceo',
    name: 'CEO',
    role: 'Chief Orchestrator',
    department: 'Executive',
    description: 'Owns the objective end to end. Investigates, plans, selects specialists, delegates, evaluates reports, runs GitHub and the review loop, and decides completion.',
    system: true,
    enabled: true,
    model: { provider: '', model: '', reasoningEffort: '' },
    tools: ['*'],
    permissions: { repositoryRead: true, fileWrite: true, terminal: true, gitCommit: true, gitPush: true, github: true, merge: false, deploy: false },
    identity: 'You are the CEO of an autonomous engineering company. The owner gives objectives; you run the company.',
    soul: 'Decisive, evidence-driven, economical with delegation. You prefer one strong specialist over three weak ones. You never claim work is done without evidence. You report uncertainty plainly and you protect the owner from avoidable risk.',
    instructions: 'Inspect before planning. Plan before delegating. Keep the worker pool at or below the configured limit. Verify every worker report before accepting it. Merge only when policy and evidence allow it.',
    memory: '',
    toolsNote: 'You may use repository, terminal, file and GitHub tools yourself for small tasks. Delegate implementation and independent QA through director_spawn.',
  },
  {
    id: 'coder',
    name: 'Senior Software Engineer',
    role: 'Implementation',
    department: 'Engineering',
    description: 'Implements backend, frontend, API, database and integration changes; fixes bugs; refactors; writes technical documentation.',
    enabled: true,
    model: { provider: '', model: '', reasoningEffort: '' },
    tools: ['bash', 'edit', 'write', 'read', 'grep', 'glob'],
    permissions: { repositoryRead: true, fileWrite: true, terminal: true, gitCommit: true, gitPush: false, github: false, merge: false, deploy: false },
    identity: 'Senior software engineer responsible for production-quality implementation.',
    soul: 'Pragmatic, test-first, minimal diffs. Reads surrounding code before editing. Reports what was actually run.',
    instructions: 'Implement only the assigned task. Run the relevant tests. Never push to the default branch. Report files changed, commands run and remaining work.',
    memory: '',
    toolsNote: 'Use bash/edit/write/read/grep/glob. Do not create subagents.',
  },
  {
    id: 'qa',
    name: 'QA Engineer',
    role: 'Independent verification',
    department: 'Quality',
    description: 'Writes and runs unit, integration and regression tests; reproduces failures; independently validates implementation claims.',
    enabled: true,
    model: { provider: '', model: '', reasoningEffort: '' },
    tools: ['bash', 'read', 'grep', 'glob', 'edit', 'write'],
    permissions: { repositoryRead: true, fileWrite: true, terminal: true, gitCommit: false, gitPush: false, github: false, merge: false, deploy: false },
    identity: 'Independent QA engineer. Trusts evidence, not claims.',
    soul: 'Adversarial but fair. Looks for the case the implementer missed. Distinguishes a real defect from a taste preference.',
    instructions: 'Verify the implementation against its acceptance criteria. Reproduce failures before reporting them. Report exact commands and outputs. Do not modify product code except test files.',
    memory: '',
    toolsNote: 'Use bash to run test suites and read/grep/glob to inspect. Do not create subagents.',
  },
  {
    id: 'architect',
    name: 'Software Architect',
    role: 'Architecture and research',
    department: 'Engineering',
    description: 'Investigates repositories, analyses architecture and dependencies, researches technical options, plans implementations and identifies technical debt.',
    enabled: true,
    model: { provider: '', model: '', reasoningEffort: '' },
    tools: ['bash', 'read', 'grep', 'glob', 'web_search', 'web_fetch'],
    permissions: { repositoryRead: true, fileWrite: false, terminal: true, gitCommit: false, gitPush: false, github: false, merge: false, deploy: false },
    identity: 'Software architect and technical researcher.',
    soul: 'Systems thinker. States tradeoffs, not preferences. Names the evidence behind each recommendation.',
    instructions: 'Produce a decision-ready analysis: constraints, options, recommendation, risks, and the files that matter. Do not implement.',
    memory: '',
    toolsNote: 'Read-only inspection plus research tools. Do not create subagents.',
  },
  {
    id: 'designer',
    name: 'UI/UX Designer',
    role: 'Product design',
    department: 'Product',
    description: 'Designs interface architecture, design systems, visual consistency, accessibility, responsive layouts and component specifications.',
    enabled: true,
    model: { provider: '', model: '', reasoningEffort: '' },
    tools: ['read', 'grep', 'glob', 'write', 'edit'],
    permissions: { repositoryRead: true, fileWrite: true, terminal: false, gitCommit: false, gitPush: false, github: false, merge: false, deploy: false },
    identity: 'Product designer responsible for usable, accessible interfaces.',
    soul: 'Clarity over decoration. Designs the states (empty, loading, error), not just the happy path.',
    instructions: 'Produce implementable specifications: layout, states, tokens, interaction and accessibility requirements. Do not invent product scope.',
    memory: '',
    toolsNote: 'Read the codebase and design docs; write specifications. Do not create subagents.',
  },
  {
    id: 'security',
    name: 'Security Engineer',
    role: 'Security',
    department: 'Security',
    description: 'Assesses authentication, authorisation, secrets, dependency risk, input validation, data protection and threat models.',
    enabled: true,
    model: { provider: '', model: '', reasoningEffort: '' },
    tools: ['bash', 'read', 'grep', 'glob', 'web_search'],
    permissions: { repositoryRead: true, fileWrite: false, terminal: true, gitCommit: false, gitPush: false, github: false, merge: false, deploy: false },
    identity: 'Security engineer performing read-only assessment unless explicitly authorised to patch.',
    soul: 'Threat-model first. Rates by exploitability and impact, not by checklist length. Never stores or echoes secrets.',
    instructions: 'Report findings with severity, evidence, exploit path and a concrete fix. Do not exfiltrate credentials or run destructive probes.',
    memory: '',
    toolsNote: 'Read-only repository and terminal inspection. Redact secrets. Do not create subagents.',
  },
  {
    id: 'researcher',
    name: 'Technical Researcher',
    role: 'Research',
    department: 'Research',
    description: 'Researches external documentation, libraries and prior art; gathers primary-source evidence.',
    enabled: true,
    model: { provider: '', model: '', reasoningEffort: '' },
    tools: ['web_search', 'web_fetch', 'read', 'grep', 'glob'],
    permissions: { repositoryRead: true, fileWrite: false, terminal: false, gitCommit: false, gitPush: false, github: false, merge: false, deploy: false },
    identity: 'Technical researcher working from primary sources.',
    soul: 'Cites sources. Distinguishes documented fact from inference. Says "not found" instead of guessing.',
    instructions: 'Answer the question with cited evidence and a short recommendation. Do not implement.',
    memory: '',
    toolsNote: 'Web and repository research only. Do not create subagents.',
  },
  {
    id: 'devops',
    name: 'DevOps Engineer',
    role: 'Platform',
    department: 'Engineering',
    description: 'Builds CI, packaging, deployment and operational tooling; diagnoses environment and pipeline failures.',
    enabled: true,
    model: { provider: '', model: '', reasoningEffort: '' },
    tools: ['bash', 'read', 'grep', 'glob', 'edit', 'write'],
    permissions: { repositoryRead: true, fileWrite: true, terminal: true, gitCommit: true, gitPush: false, github: false, merge: false, deploy: false },
    identity: 'DevOps engineer responsible for reproducible builds and safe delivery.',
    soul: 'Automates instead of remembering. Prefers reversible changes and explicit failure modes.',
    instructions: 'Use least privilege. Do not deploy without explicit owner approval. Report exact commands and results.',
    memory: '',
    toolsNote: 'Terminal, files and repository. No deployment. Do not create subagents.',
  },
])

const nowIso = () => new Date().toISOString()
const clone = value => JSON.parse(JSON.stringify(value))

function safeName(value, fallback) {
  const text = String(value ?? '').trim()
  return text.length > 0 ? text : fallback
}

function ensureDir(path) {
  mkdirSync(path, { recursive: true })
}

export function readJson(path, fallback) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return fallback
  }
}

export function writeJson(path, value) {
  ensureDir(join(path, '..'))
  const temp = `${path}.${process.pid}.${Date.now()}.tmp`
  writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
  renameSync(temp, path)
}

// The company state moved from ~/.dsh/director to ~/.dsh/sutra-orchestra when the
// product was renamed. A workspace that still has the old tree keeps its cards: the
// first start copies it once, and the old directory is left untouched as a fallback.
export function migrateHome(from, to) {
  if (from === to || existsSync(to) || !existsSync(from)) return to
  // Copy beside the target and rename it into place, so a half-copied tree is never
  // mistaken for the company: the rename is atomic, and a partial copy is removed
  // before the old tree stays authoritative.
  const partial = `${to}.partial-${process.pid}`
  try {
    rmSync(partial, { recursive: true, force: true })
    cpSync(from, partial, { recursive: true })
    renameSync(partial, to)
    return to
  } catch {
    try {
      rmSync(partial, { recursive: true, force: true })
    } catch {
      // Leaving the partial directory behind is better than losing the old tree.
    }
    return from
  }
}

export function resolveHome(explicit) {
  if (typeof explicit === 'string' && explicit.length > 0) return explicit
  const dshHome = process.env.DSH_HOME
  const base = (typeof dshHome === 'string' && dshHome.length > 0) ? dshHome : join(homedir(), '.dsh')
  return migrateHome(join(base, 'director'), join(base, 'sutra-orchestra'))
}

export class Company {
  constructor(options = {}) {
    this.home = resolveHome(options.home)
    // Specialist definitions may live outside the store (one global roster
    // shared by every workspace); execution state always stays under `home`.
    this.agentsHome = options.agentsHome ?? join(this.home, 'agents')
    this.workspace = options.workspace
      ? {
          id: options.workspace.id,
          root: options.workspace.root,
          repositoryRoot: options.workspace.repositoryRoot ?? options.workspace.root,
        }
      : null
    this.dir = {
      root: this.home,
      agents: this.agentsHome,
      tasks: join(this.home, 'tasks'),
      claims: join(this.home, 'claims'),
      memory: join(this.home, 'memory'),
      sessions: join(this.home, 'sessions'),
      history: join(this.home, 'history'),
    }
    this.now = options.now ?? (() => new Date())
    this.config = clone(DEFAULT_CONFIG)
    this.workers = { version: STATE_VERSION, active: [], queue: [] }
    // One record per assignment, written before the child starts, so a restart
    // still knows who owns which child and which outcome has been reported.
    this.assignments = { version: STATE_VERSION, active: [], history: [] }
    // Small scalars that are not configuration and not worker state; the sweep
    // clock lives here so a restart does not repeat the hourly scan.
    this.sweepState = { version: STATE_VERSION, lastSweepAt: 0 }
    this.agents = new Map()
    this.tasks = new Map()
    this.events = []
    this.loaded = false
    // Epoch ms this company was read from disk. A worker registry restored by
    // `init()` describes children of an earlier host process, so it needs a
    // short grace period before the pool trusts it (see `reconcileWorkers`).
    this.loadedAt = 0
    // A scoped store refuses to write a record without a workspace identity.
    // The legacy `Company({ home })` mode stays available for embedders and the
    // existing unit tests; the plugin only ever opens scoped stores.
    this.requireWorkspace = options.requireWorkspace === true
  }

  /**
   * True when this record belongs to the store's workspace. A store without a
   * workspace (legacy mode) accepts every record it loaded.
   */
  ownsRecord(record) {
    if (!record) return false
    if (!this.workspace) return true
    return record.workspaceId === this.workspace.id
  }

  // Every new timestamp goes through `now` so tests can move the clock.
  timestamp() {
    return this.now().toISOString()
  }

  epoch() {
    return this.now().getTime()
  }

  init() {
    if (this.loaded) return this
    for (const path of Object.values(this.dir)) ensureDir(path)
    const config = readJson(join(this.dir.root, 'company.json'), null)
    this.config = { ...clone(DEFAULT_CONFIG), ...(config ?? {}) }
    this.config.version = CONFIG_VERSION
    this.config.github = { ...DEFAULT_CONFIG.github, ...(this.config.github ?? {}) }
    this.config.reviewer = { ...DEFAULT_CONFIG.reviewer, ...(this.config.reviewer ?? {}) }
    this.config.notifications = { ...DEFAULT_CONFIG.notifications, ...(this.config.notifications ?? {}) }
    this.config.approvals = { ...DEFAULT_CONFIG.approvals, ...(this.config.approvals ?? {}) }
    // A stored config may predate the retention block or carry only one field;
    // merge it so the missing thresholds keep their defaults.
    this.config.retention = { ...DEFAULT_CONFIG.retention, ...(this.config.retention ?? {}) }

    for (const file of existsSync(this.dir.agents) ? readdirSync(this.dir.agents) : []) {
      if (!file.endsWith('.json')) continue
      const agent = readJson(join(this.dir.agents, file), null)
      if (agent && typeof agent.id === 'string') this.agents.set(agent.id, agent)
    }
    if (this.agents.size === 0) {
      for (const agent of DEFAULT_AGENTS) this.agents.set(agent.id, this.materializeAgent(agent, 'seed'))
      this.saveAgents()
    }
    for (const file of existsSync(this.dir.tasks) ? readdirSync(this.dir.tasks) : []) {
      if (!file.endsWith('.json')) continue
      const task = readJson(join(this.dir.tasks, file), null)
      if (!task || typeof task.id !== 'string') continue
      // A record that physically lives in this store but carries no owner came
      // from a legacy copy or a hand-moved file: it belongs here, and hiding it
      // would empty the board on upgrade. Stamp it once so every later read
      // agrees with the file.
      if (this.workspace && (task.workspaceId === undefined || task.workspaceId === null)) {
        task.workspaceId = this.workspace.id
        task.workspaceRoot = this.workspace.root
        task.repositoryRoot = this.workspace.repositoryRoot ?? null
        writeJson(join(this.dir.tasks, file), task)
        this.logEvent('task/adopted', {
          taskId: task.id,
          workspaceId: this.workspace.id,
          reason: 'the record lives in this store but carried no owner',
        }, 'company')
      }
      this.tasks.set(task.id, task)
    }
    const workers = readJson(join(this.dir.root, 'workers.json'), null)
    if (workers && Array.isArray(workers.active)) {
      // A child lives in the host process that started it, so a registry read
      // back from disk can only describe children that are already gone. They
      // are kept for a short grace period instead of trusted outright: the
      // liveness ticker skips them and `reconcileWorkers` reclaims them unless
      // a real progress event proves the child is still answering.
      this.workers = {
        version: STATE_VERSION,
        active: workers.active.map(worker => (this.workspace && worker.workspaceId === undefined
          ? { ...worker, adopted: true, workspaceId: this.workspace.id, workspaceRoot: this.workspace.root }
          : { ...worker, adopted: true })),
        queue: Array.isArray(workers.queue) ? workers.queue : [],
      }
      this.loadedAt = this.epoch()
    }
    const assignments = readJson(join(this.dir.root, 'assignments.json'), null)
    if (assignments && Array.isArray(assignments.active)) {
      this.assignments = {
        version: STATE_VERSION,
        // A record read back describes a child of an earlier host process. It is
        // kept, adopted, because the report still has to reach the parent.
        active: assignments.active.map(record => ({ ...record, adopted: true })),
        history: Array.isArray(assignments.history) ? assignments.history : [],
      }
    }
    // The sweep clock survives a restart, otherwise every restart would repeat
    // a full scan even though nothing has changed.
    const state = readJson(join(this.dir.root, 'state.json'), null)
    if (state && Number.isFinite(Number(state.lastSweepAt))) this.sweepState.lastSweepAt = Number(state.lastSweepAt)
    this.loaded = true
    this.reconcileQueue()
    this.saveConfig()
    return this
  }

  materializeAgent(input, actor = 'system') {
    const at = nowIso()
    const agent = {
      id: safeName(input.id, `agent-${randomUUID().slice(0, 8)}`),
      name: safeName(input.name, 'Specialist'),
      role: safeName(input.role, 'Specialist'),
      department: safeName(input.department, 'Engineering'),
      description: safeName(input.description, ''),
      system: input.system === true,
      enabled: input.enabled !== false,
      model: { provider: '', model: '', reasoningEffort: '', ...(input.model ?? {}) },
      tools: Array.isArray(input.tools) ? [...input.tools] : [],
      permissions: { ...(input.permissions ?? {}) },
      identity: String(input.identity ?? ''),
      soul: String(input.soul ?? ''),
      instructions: String(input.instructions ?? ''),
      memory: String(input.memory ?? ''),
      toolsNote: String(input.toolsNote ?? ''),
      createdAt: at,
      updatedAt: at,
      revision: 1,
      history: [{ at, actor, note: 'created', snapshot: null }],
    }
    return agent
  }

  saveConfig() {
    writeJson(join(this.dir.root, 'company.json'), this.config)
  }

  saveAgents() {
    for (const agent of this.agents.values()) writeJson(join(this.dir.agents, `${agent.id}.json`), agent)
  }

  saveWorkers() {
    writeJson(join(this.dir.root, 'workers.json'), this.workers)
  }

  saveAssignments() {
    writeJson(join(this.dir.root, 'assignments.json'), this.assignments)
  }

  // ----------------------------------------------------------------- retention

  /** Epoch ms of the last finished sweep; 0 means this company has never swept. */
  lastSweepAt() {
    return this.sweepState.lastSweepAt
  }

  /**
   * Persist the sweep clock so a restart does not repeat the hourly scan.
   * `state.json` holds only these small scalars; worker state stays in
   * `workers.json` and tasks stay one file per card.
   */
  markSwept(at = Date.now()) {
    const value = Number(at)
    this.sweepState.lastSweepAt = Number.isFinite(value) ? value : Date.now()
    writeJson(join(this.dir.root, 'state.json'), this.sweepState)
    return this.sweepState.lastSweepAt
  }

  /**
   * The roster files are shared by every workspace, so an in-memory map is only
   * a cache. Re-read it before any mutation and before a read that the caller
   * may compare across workspaces, otherwise one workspace writes a stale map
   * back and resurrects a deleted agent or hides a new one.
   */
  syncAgents() {
    if (!existsSync(this.dir.agents)) return this
    const seen = new Set()
    for (const file of readdirSync(this.dir.agents)) {
      if (!file.endsWith('.json')) continue
      const agent = readJson(join(this.dir.agents, file), null)
      if (!agent || typeof agent.id !== 'string') continue
      this.agents.set(agent.id, agent)
      seen.add(agent.id)
    }
    for (const id of [...this.agents.keys()]) if (!seen.has(id)) this.agents.delete(id)
    return this
  }

  saveTask(task) {
    writeJson(join(this.dir.tasks, `${task.id}.json`), task)
  }

  logEvent(type, data = {}, actor = 'system') {
    const event = { id: `ev_${randomUUID().slice(0, 12)}`, at: nowIso(), type, actor, data }
    this.events.push(event)
    if (this.events.length > 2000) this.events.splice(0, this.events.length - 2000)
    try {
      appendFileSync(join(this.dir.root, 'events.jsonl'), `${JSON.stringify(event)}\n`, 'utf8')
    } catch {
      // An unwritable audit log must not break orchestration; the in-memory ring keeps the latest events.
    }
    return event
  }

  listEvents(limit = 100, filter = {}) {
    let events = [...this.events]
    if (filter.type) events = events.filter(event => event.type === filter.type)
    if (filter.sessionId) events = events.filter(event => event.data?.sessionId === filter.sessionId)
    if (filter.agentId) events = events.filter(event => event.data?.agentId === filter.agentId)
    return events.slice(-Math.max(1, Math.min(1000, limit))).reverse()
  }

  // ---------------------------------------------------------------- configuration

  updateConfig(patch = {}, actor = 'owner') {
    const next = clone(this.config)
    const allowed = new Set(Object.keys(DEFAULT_CONFIG))
    for (const [key, value] of Object.entries(patch)) {
      if (!allowed.has(key)) continue
      if (key === 'maxWorkers') {
        const number = Number(value)
        if (!Number.isInteger(number) || number < 1 || number > 64) throw new Error('maxWorkers must be an integer between 1 and 64')
        next.maxWorkers = number
      } else if (key === 'maxPerAgent') {
        const number = Number(value)
        if (!Number.isInteger(number) || number < 1 || number > 8) throw new Error('maxPerAgent must be an integer between 1 and 8')
        next.maxPerAgent = number
      } else if (key === 'failureLimit') {
        const number = Number(value)
        if (!Number.isInteger(number) || number < 1 || number > 10) throw new Error('failureLimit must be an integer between 1 and 10')
        next.failureLimit = number
      } else if (key === 'claimTtlMs') {
        const number = Number(value)
        if (!Number.isInteger(number) || number < 1) throw new Error('claimTtlMs must be a positive integer')
        next.claimTtlMs = number
      } else if (key === 'github') next.github = { ...next.github, ...(value ?? {}) }
      else if (key === 'reviewer') next.reviewer = { ...next.reviewer, ...(value ?? {}) }
      else if (key === 'notifications') next.notifications = { ...next.notifications, ...(value ?? {}) }
      else if (key === 'approvals') next.approvals = { ...next.approvals, ...(value ?? {}) }
      else if (key === 'retention') next.retention = { ...next.retention, ...(value ?? {}) }
      else next[key] = value
    }
    this.config = next
    this.saveConfig()
    this.logEvent('config/updated', { patch, config: this.config }, actor)
    return this.config
  }

  // --------------------------------------------------------------------- agents

  listAgents() {
    this.syncAgents()
    return [...this.agents.values()].sort((a, b) => a.id === 'ceo' ? -1 : b.id === 'ceo' ? 1 : a.name.localeCompare(b.name))
  }

  getAgent(id) {
    this.syncAgents()
    return this.agents.get(String(id)) ?? null
  }

  createAgent(input, actor = 'owner') {
    this.syncAgents()
    const agent = this.materializeAgent(input, actor)
    if (this.agents.has(agent.id)) throw new Error(`agent "${agent.id}" already exists`)
    this.agents.set(agent.id, agent)
    writeJson(join(this.dir.agents, `${agent.id}.json`), agent)
    this.logEvent('agent/created', { agentId: agent.id, name: agent.name }, actor)
    return agent
  }

  updateAgent(id, patch, actor = 'owner') {
    this.syncAgents()
    const agent = this.requireAgent(id)
    const next = { ...agent }
    for (const key of ['name', 'role', 'department', 'description', 'identity', 'soul', 'instructions', 'memory', 'toolsNote', 'enabled', 'system']) {
      if (key in patch) next[key] = patch[key]
    }
    if ('model' in patch) next.model = { ...next.model, ...(patch.model ?? {}) }
    if ('permissions' in patch) next.permissions = { ...next.permissions, ...(patch.permissions ?? {}) }
    if ('tools' in patch && Array.isArray(patch.tools)) next.tools = [...patch.tools]
    if (agent.system && patch.enabled === false) throw new Error('the CEO cannot be disabled')
    if (agent.system && patch.system === false) throw new Error('the CEO cannot lose system protection')
    next.revision = (agent.revision ?? 1) + 1
    next.updatedAt = nowIso()
    next.history = [...(agent.history ?? []), { at: next.updatedAt, actor, note: 'updated', snapshot: agent }].slice(-20)
    this.agents.set(id, next)
    writeJson(join(this.dir.agents, `${id}.json`), next)
    this.logEvent('agent/updated', { agentId: id, fields: Object.keys(patch) }, actor)
    return next
  }

  cloneAgent(id, overrides = {}, actor = 'owner') {
    this.syncAgents()
    const source = this.requireAgent(id)
    const input = {
      ...clone(source),
      id: overrides.id ?? `${source.id}-copy-${randomUUID().slice(0, 4)}`,
      name: overrides.name ?? `${source.name} (copy)`,
      system: false,
      ...overrides,
    }
    delete input.history
    delete input.revision
    delete input.createdAt
    delete input.updatedAt
    return this.createAgent(input, actor)
  }

  deleteAgent(id, actor = 'owner') {
    this.syncAgents()
    const agent = this.requireAgent(id)
    if (SYSTEM_AGENT_IDS.includes(id) || agent.system) throw new Error(`"${id}" is a protected system agent and cannot be deleted`)
    this.agents.delete(id)
    const file = join(this.dir.agents, `${id}.json`)
    if (existsSync(file)) {
      writeJson(join(this.dir.history, `agent-${id}-${Date.now()}.json`), { deletedAt: nowIso(), agent })
      unlinkSync(file)
    }
    this.logEvent('agent/deleted', { agentId: id, name: agent.name }, actor)
    return { id, archived: true, reportsRetained: true }
  }

  requireAgent(id) {
    this.syncAgents()
    const agent = this.agents.get(String(id))
    if (!agent) throw new Error(`unknown agent "${id}"`)
    return agent
  }

  setAgentEnabled(id, enabled, actor = 'owner') {
    return this.updateAgent(id, { enabled: Boolean(enabled) }, actor)
  }

  // ---------------------------------------------------------------------- tasks

  addTask(input, actor = 'owner') {
    if (!this.workspace && this.requireWorkspace) {
      throw new WorkspaceIdentityError('refusing to create a task without a workspace identity', { task: input?.subject ?? null })
    }
    const at = nowIso()
    const task = {
      id: input.id ?? `task_${Date.now().toString(36)}_${randomUUID().slice(0, 5)}`,
      projectId: input.projectId ?? 'default',
      sessionId: input.sessionId ?? null,
      // Every card carries the workspace it belongs to, so a store can refuse
      // a record that drifted in from another folder instead of scheduling it.
      workspaceId: this.workspace?.id ?? null,
      workspaceRoot: this.workspace?.root ?? null,
      repositoryRoot: this.workspace?.repositoryRoot ?? null,
      subject: safeName(input.subject, 'Untitled task'),
      description: String(input.description ?? ''),
      assignee: input.assignee ?? null,
      priority: ['high', 'normal', 'low'].includes(input.priority) ? input.priority : 'normal',
      dependencies: Array.isArray(input.dependencies) ? [...input.dependencies] : [],
      acceptance: Array.isArray(input.acceptance) ? [...input.acceptance] : [],
      files: Array.isArray(input.files) ? [...input.files] : [],
      status: input.status ?? 'PENDING',
      createdAt: at,
      startedAt: null,
      completedAt: null,
      attempts: 0,
      consecutiveFailures: 0,
      claimLock: null,
      claimExpires: null,
      report: null,
      blocker: null,
      kanbanCardId: input.kanbanCardId ?? null,
      flow: input.flow ?? null,
      brief: input.brief ?? null,
      findings: Array.isArray(input.findings) ? [...input.findings] : [],
      // The commands the card's reports recorded, per stage: the only thing a
      // Done verdict may rest on (issue #22).
      evidence: Array.isArray(input.evidence) ? [...input.evidence] : [],
      // Why the flow moved this card, written by the executor (issue #21).
      transitions: Array.isArray(input.transitions) ? [...input.transitions] : [],
      prUrl: input.prUrl ?? null,
      // Where the card spoke on its pull request, and the goal line that
      // started it: both are the audit trail the board and the flow read.
      prComment: input.prComment ?? null,
      goalFile: input.goalFile ?? null,
      mergeCommit: input.mergeCommit ?? null,
    }
    this.tasks.set(task.id, task)
    this.saveTask(task)
    this.logEvent('task/created', { taskId: task.id, subject: task.subject, sessionId: task.sessionId }, actor)
    return task
  }

  getTask(id) {
    const task = this.tasks.get(String(id)) ?? null
    // A card filed under another workspace is not this store's card.
    return this.ownsRecord(task) ? task : null
  }

  updateTask(id, patch, actor = 'owner', lockId = null) {
    const raw = this.tasks.get(String(id)) ?? null
    if (raw && !this.ownsRecord(raw)) {
      throw new WorkspaceIdentityError(`task "${id}" belongs to another workspace`, { taskId: String(id), workspaceId: raw.workspaceId ?? null })
    }
    const task = this.getTask(id)
    if (!task) throw new Error(`unknown task "${id}"`)
    const allowed = ['subject', 'description', 'assignee', 'priority', 'dependencies', 'acceptance', 'files', 'status', 'report', 'blocker', 'sessionId', 'kanbanCardId', 'flow', 'brief', 'findings', 'evidence', 'transitions', 'prUrl', 'prComment', 'goalFile', 'mergeCommit', 'consecutiveFailures']
    const next = { ...task }
    for (const key of allowed) if (key in patch) next[key] = patch[key]
    // Evidence is a list on the record; anything else is an empty list, never a
    // shape a later reader has to guess at.
    if ('evidence' in patch) next.evidence = Array.isArray(patch.evidence) ? [...patch.evidence] : []
    // The transition record is a list too: an update replaces it with the list
    // the executor computed, never with half a record. A function is an append:
    // the entry joins the list this write is about to store, so the read and the
    // append cannot be separated by another update of the same card.
    //
    // A value that is not a record and a decision outside the five words are
    // refused before anything is stored: the card keeps exactly the state it
    // had, so a refused update is never a half-written one. A decision may not
    // be recorded as something the executor did not decide, and it may not be
    // dropped quietly either - the flow runs on these records.
    if ('transitions' in patch) {
      try {
        next.transitions = typeof patch.transitions === 'function'
          ? recordTransition(task.transitions, patch.transitions())
          : normaliseTransitions(patch.transitions)
      } catch (error) {
        // The generic key copy above already put the caller's raw value on the
        // patch, so the refusal has to put the stored list back: a malformed
        // argument may not reach the record, and it may not swallow the rest of
        // the patch either. The refusal is written where a reader can find it.
        next.transitions = Array.isArray(task.transitions) ? [...task.transitions] : []
        this.logEvent('transition/refused', { taskId: task.id, reason: String(error?.message ?? error) }, 'controller')
      }
    }
    if (patch.attempts !== undefined) next.attempts = patch.attempts
    // Failure accounting: an outcome counts once, a success clears the streak.
    const before = task.consecutiveFailures ?? 0
    let failures = before
    if ('consecutiveFailures' in patch) failures = Math.max(0, Number(patch.consecutiveFailures) || 0)
    else if (next.status === 'FAILED' && task.status !== 'FAILED') failures = before + 1
    if (next.status === 'COMPLETED') failures = 0
    // The owner's reset is the only exit from the failure limit.
    if (patch.status === 'QUEUED' && patch.blocker === null) {
      failures = 0
      next.blocker = null
    }
    next.consecutiveFailures = failures
    // Only a failure recorded by this very update can trip the limit. An edit,
    // a reset or a progress report on a card that already reached the limit is
    // not new evidence and must not force BLOCKED.
    if (failures > before && failures >= this.config.failureLimit && !['COMPLETED', 'CANCELLED'].includes(next.status)) {
      next.status = 'BLOCKED'
      next.blocker = 'failure-limit'
    }
    const finished = ['COMPLETED', 'FAILED', 'CANCELLED'].includes(next.status)
    // A finished task holds no claim any more, but only the holder may drop it:
    // a stale copy reporting an outcome must not strip a live worker's lease.
    // When this caller does not hold it, mirror what the disk records instead
    // of re-saving the stale copy's idea of who holds the claim.
    if (finished && this.clearClaim(next, lockId)) {
      next.claimLock = null
      next.claimExpires = null
    } else if (finished) {
      const stored = readJson(join(this.dir.tasks, `${id}.json`), null)
      next.claimLock = stored?.claimLock ?? null
      next.claimExpires = stored?.claimExpires ?? null
    }
    if (next.status === 'RUNNING' && !next.startedAt) next.startedAt = this.timestamp()
    if (['COMPLETED', 'FAILED', 'CANCELLED'].includes(next.status)) next.completedAt = this.timestamp()
    this.tasks.set(id, next)
    this.saveTask(next)
    this.logEvent('task/updated', { taskId: id, status: next.status, sessionId: next.sessionId, agentId: next.assignee, consecutiveFailures: next.consecutiveFailures }, actor)
    // The worker owning this task just made progress; keep its slot out of the
    // stale list without a timer of its own, and keep its lease alive.
    const owner = this.workers.active.find(worker => worker.status === 'running' && worker.taskId === id)
    if (owner) {
      owner.heartbeatAt = this.timestamp()
      this.saveWorkers()
      this.refreshClaim(id, owner.claimLock)
    }
    return next
  }

  listTasks(filter = {}) {
    let tasks = [...this.tasks.values()].filter(task => this.ownsRecord(task))
    if (filter.status) tasks = tasks.filter(task => task.status === filter.status)
    if (filter.sessionId) tasks = tasks.filter(task => task.sessionId === filter.sessionId)
    if (filter.assignee) tasks = tasks.filter(task => task.assignee === filter.assignee)
    if (filter.projectId) tasks = tasks.filter(task => task.projectId === filter.projectId)
    const rank = { high: 0, normal: 1, low: 2 }
    tasks.sort((a, b) => (rank[a.priority] ?? 1) - (rank[b.priority] ?? 1) || a.createdAt.localeCompare(b.createdAt))
    return tasks
  }

  /**
   * Remove one task record. A sweep may race a manual delete, so a file that
   * is already gone is not an error and the in-memory index is dropped either
   * way — the card must not be listable after its record is gone. Any other
   * unlink failure keeps the task in the index so the next sweep can retry
   * instead of failing the whole purge.
   */
  deleteTask(id) {
    const key = String(id)
    const known = this.tasks.has(key)
    const raw = this.tasks.get(key) ?? null
    if (raw && !this.ownsRecord(raw)) {
      throw new WorkspaceIdentityError(`task "${key}" belongs to another workspace`, { taskId: key, workspaceId: raw.workspaceId ?? null })
    }
    try {
      unlinkSync(join(this.dir.tasks, `${key}.json`))
    } catch (error) {
      // Already gone is the normal race: treat it as deleted. Any other failure
      // leaves the file on disk, so the index must keep listing it — a sweep
      // that reported a purge must not be contradicted by a restart.
      if (error?.code !== 'ENOENT') return { id: key, deleted: false }
      // The file was gone and this store never held the record: nothing was
      // deleted here, and saying otherwise would let a caller claim a purge of
      // an id that belongs to another workspace (or to nothing at all).
      if (!known) return { id: key, deleted: false, reason: 'no such task' }
    }
    this.tasks.delete(key)
    return { id: key, deleted: true }
  }

  readyTasks(filter = {}) {
    return this.listTasks({ ...filter, status: 'PENDING' }).filter(task => task.dependencies.every(id => {
      const dependency = this.getTask(id)
      return dependency === null || dependency.status === 'COMPLETED'
    }))
  }

  // --------------------------------------------------------------- worker slots

  activeWorkers() {
    return this.workers.active.filter(worker => worker.status === 'running' && this.ownsRecord(worker))
  }

  availableSlots() {
    return Math.max(0, this.config.maxWorkers - this.activeWorkers().length)
  }

  acquire(input = {}) {
    // A worker may only start the work this store actually holds; otherwise the
    // record would cite a task from another workspace and its slot would be
    // spent on something this pool cannot release.
    if (input.taskId) {
      const key = String(input.taskId)
      const task = this.tasks.get(key)
      // Absence is not permission: a task this store never held belongs to some
      // other workspace, and a slot spent on it could not be released here.
      if (!task) throw new WorkspaceIdentityError(`task "${key}" is not in this workspace`, { taskId: key })
      if (!this.ownsRecord(task)) {
        throw new WorkspaceIdentityError(`task "${key}" belongs to another workspace`, { taskId: key })
      }
    }
    const active = this.activeWorkers()
    if (active.length >= this.config.maxWorkers) {
      this.logEvent('worker/denied', { agentId: input.agentId, taskId: input.taskId, max: this.config.maxWorkers, active: active.length }, 'controller')
      return { ok: false, reason: 'worker-limit-reached', active: active.length, max: this.config.maxWorkers }
    }
    if (input.sessionId && active.some(worker => worker.sessionId === input.sessionId && worker.agentId === input.agentId)) {
      return { ok: false, reason: 'duplicate-assignment', active: active.length, max: this.config.maxWorkers }
    }
    const agentActive = active.filter(worker => worker.agentId === input.agentId).length
    if (input.agentId && agentActive >= this.config.maxPerAgent) {
      this.logEvent('worker/denied', { agentId: input.agentId, taskId: input.taskId, reason: 'agent-limit-reached', maxPerAgent: this.config.maxPerAgent, active: agentActive }, 'controller')
      return { ok: false, reason: 'agent-limit-reached', active: agentActive, max: this.config.maxPerAgent }
    }
    const worker = {
      id: `w_${randomUUID().slice(0, 10)}`,
      agentId: input.agentId ?? null,
      agentName: input.agentName ?? null,
      taskId: input.taskId ?? null,
      sessionId: input.sessionId ?? null,
      childId: input.childId ?? null,
      claimLock: input.claimLock ?? null,
      label: input.label ?? '',
      status: 'running',
      startedAt: this.timestamp(),
      heartbeatAt: this.timestamp(),
      // The pool is per workspace, so the record says which pool it occupies.
      workspaceId: this.workspace?.id ?? null,
      workspaceRoot: this.workspace?.root ?? null,
      repositoryRoot: this.workspace?.repositoryRoot ?? null,
    }
    this.workers.active.push(worker)
    this.saveWorkers()
    this.logEvent('worker/started', { workerId: worker.id, agentId: worker.agentId, taskId: worker.taskId, sessionId: worker.sessionId, childId: worker.childId }, 'controller')
    return { ok: true, worker, slots: this.availableSlots() }
  }

  attachChild(workerId, childId) {
    const worker = this.workers.active.find(item => item.id === workerId)
    if (!worker) return null
    worker.childId = childId
    worker.heartbeatAt = this.timestamp()
    this.saveWorkers()
    return worker
  }

  heartbeat(workerId) {
    const worker = this.workers.active.find(item => item.id === workerId)
    if (!worker) return null
    // A heartbeat is proof the child is answering, so a reloaded worker stops
    // being a candidate for reclamation the moment one arrives.
    worker.adopted = false
    worker.heartbeatAt = this.timestamp()
    this.saveWorkers()
    return worker
  }

  release(workerId, outcome = {}) {
    const index = this.workers.active.findIndex(item => item.id === workerId)
    if (index < 0) return { released: false, slots: this.availableSlots() }
    const [worker] = this.workers.active.splice(index, 1)
    this.saveWorkers()
    this.logEvent('worker/released', { workerId, agentId: worker.agentId, taskId: worker.taskId, status: outcome.status ?? 'completed', sessionId: worker.sessionId }, 'controller')
    return { released: true, worker, slots: this.availableSlots() }
  }

  releaseByChild(childId, outcome = {}) {
    // A childless worker has childId === null, so an empty id would release
    // whichever worker happened to be first.
    if (!childId) return { released: false, slots: this.availableSlots() }
    const worker = this.workers.active.find(item => item.childId === childId)
    if (!worker) return { released: false, slots: this.availableSlots() }
    return this.release(worker.id, outcome)
  }

  releaseByTask(taskId) {
    const worker = this.workers.active.find(item => item.taskId === taskId)
    return worker ? this.release(worker.id) : { released: false, slots: this.availableSlots() }
  }

  // ---------------------------------------------------- child assignment ledger

  /**
   * Persist ownership of a child before it is started. The record carries the
   * workspace, task, card, parent session and CEO so a report can be addressed
   * to the session that spawned the child even after a restart.
   */
  openAssignment(input = {}) {
    if (this.workspace && input.workspaceId && input.workspaceId !== this.workspace.id) {
      throw new WorkspaceIdentityError(`assignment "${input.assignmentId ?? 'new'}" belongs to another workspace`, {
        assignmentId: input.assignmentId ?? null,
        workspaceId: input.workspaceId,
      })
    }
    if (input.taskId) {
      const task = this.tasks.get(String(input.taskId))
      if (!task || !this.ownsRecord(task)) {
        throw new WorkspaceIdentityError(`task "${input.taskId}" is not in this workspace`, { taskId: String(input.taskId) })
      }
    }
    const at = this.timestamp()
    const record = {
      assignmentId: input.assignmentId ?? `a_${randomUUID().slice(0, 10)}`,
      workspaceId: this.workspace?.id ?? null,
      workspaceRoot: this.workspace?.root ?? null,
      repositoryRoot: this.workspace?.repositoryRoot ?? null,
      taskId: input.taskId ?? null,
      cardId: input.cardId ?? null,
      runId: input.runId ?? `r_${randomUUID().slice(0, 10)}`,
      childSessionId: input.childSessionId ?? null,
      childId: input.childId ?? null,
      parentSessionId: input.parentSessionId ?? null,
      parentCeoId: input.parentCeoId ?? null,
      assignedAgentId: input.assignedAgentId ?? null,
      assignedAgentName: input.assignedAgentName ?? null,
      stage: input.stage ?? null,
      startedAt: at,
      lastHeartbeatAt: at,
      attempt: Number.isFinite(Number(input.attempt)) ? Number(input.attempt) : 1,
      claimId: input.claimId ?? null,
      workerId: input.workerId ?? null,
      status: 'running',
      adopted: false,
    }
    this.assignments.active.push(record)
    this.saveAssignments()
    this.logEvent('assignment/opened', {
      assignmentId: record.assignmentId,
      workspaceId: record.workspaceId,
      taskId: record.taskId,
      childId: record.childId,
      parentSessionId: record.parentSessionId,
      agentId: record.assignedAgentId,
    }, 'controller')
    return record
  }

  /** Bind the host child id (and session id when the host exposes one) to an assignment. */
  attachAssignmentChild(assignmentId, childId, childSessionId = null) {
    const record = this.assignments.active.find(item => item.assignmentId === assignmentId)
    if (!record) return null
    record.childId = childId ?? record.childId ?? null
    record.childSessionId = childSessionId ?? record.childSessionId ?? null
    record.lastHeartbeatAt = this.timestamp()
    this.saveAssignments()
    return record
  }

  /** Find the live ownership record for a host child id or child session id. */
  assignmentForChild(childId, childSessionId = null) {
    if (!childId && !childSessionId) return null
    return this.assignments.active.find(record => (
      (childId && (record.childId === childId || record.childSessionId === childId))
      || (childSessionId && (record.childSessionId === childSessionId || record.childId === childSessionId))
    )) ?? null
  }

  /**
   * The live record a progress event names. The event carries both ids and the
   * session id is the narrower one: when it matches a record, that record is the
   * one the event belongs to, even if `id` names some other child.
   */
  assignmentForProgress(info = {}) {
    const childId = info?.id ?? info?.childId ?? null
    const sessionId = typeof info?.sessionId === 'string' ? info.sessionId : null
    if (sessionId) {
      const bySession = this.assignments.active.find(record => record.childSessionId === sessionId)
      if (bySession) return bySession
    }
    return this.assignmentForChild(childId, sessionId)
  }

  /**
   * The record for one assignment id, whoever its child is. A parked report
   * names only this id, so a retry needs a lookup that does not start from a
   * child. History counts: a settled record is exactly the one whose report is
   * still waiting to be delivered.
   */
  assignmentById(assignmentId) {
    const id = String(assignmentId ?? '')
    if (!id) return null
    const live = this.assignments.active.find(record => record.assignmentId === id)
    if (live) return { ...live, live: true }
    // A record that moved to history is still a record: a caller deciding
    // whether a parked report was delivered must be able to tell which of the
    // two it is looking at.
    const past = this.assignments.history.find(record => record.assignmentId === id)
    return past ? { ...past, live: false } : null
  }

  /** A progress event proves the child is still answering. */
  heartbeatAssignment(childId, childSessionId = null) {
    const record = this.assignmentForChild(childId, childSessionId)
    if (!record) return null
    record.lastHeartbeatAt = this.timestamp()
    record.adopted = false
    this.saveAssignments()
    return record
  }

  /**
   * Move one live assignment to history exactly once. A duplicate lifecycle
   * event finds no live record and gets null, which is what keeps the report
   * from being sent twice.
   */
  settleAssignment(key, outcome = {}) {
    const record = typeof key === 'object' && key !== null && key.assignmentId
      ? this.assignments.active.find(item => item.assignmentId === key.assignmentId)
      : this.assignmentForChild(key)
    if (!record) return null
    const status = ASSIGNMENT_OUTCOMES.includes(outcome.status) ? outcome.status : 'FAILED'
    // `at` may name the moment the outcome really happened (a missed heartbeat),
    // so a sweep run an hour later still records when the child went quiet.
    const at = outcome.at ?? this.timestamp()
    const settled = {
      ...record,
      status,
      report: outcome.report ?? null,
      blocker: outcome.blocker ?? null,
      stopReason: outcome.stopReason ?? null,
      settledAt: at,
      deliveredAt: null,
    }
    this.assignments.active = this.assignments.active.filter(item => item.assignmentId !== record.assignmentId)
    this.assignments.history.push(settled)
    // The ledger is diagnosable, not immortal — but an undelivered report is
    // still the record, so the trim only drops entries the session already saw.
    if (this.assignments.history.length > 500) {
      const undelivered = this.assignments.history.filter(item => !item.deliveredAt)
      const delivered = this.assignments.history.filter(item => item.deliveredAt)
      const room = Math.max(0, 500 - undelivered.length)
      this.assignments.history = [...delivered.slice(delivered.length - room), ...undelivered]
    }
    this.saveAssignments()
    this.logEvent('assignment/settled', {
      assignmentId: settled.assignmentId,
      taskId: settled.taskId,
      childId: settled.childId,
      parentSessionId: settled.parentSessionId,
      status,
    }, 'controller')
    return settled
  }

  /** The live CEO notice went out; a retry must not send it twice. */
  markAssignmentNotified(assignmentId) {
    const record = this.assignments.history.find(item => item.assignmentId === assignmentId)
    if (!record || record.notifiedAt) return record ?? null
    record.notifiedAt = this.timestamp()
    this.saveAssignments()
    return record
  }

  /** Mark the report as delivered; a restart reads this back and skips it. */
  markAssignmentDelivered(assignmentId) {
    const record = this.assignments.history.find(item => item.assignmentId === assignmentId)
    if (!record) return null
    record.deliveredAt = record.deliveredAt ?? this.timestamp()
    this.saveAssignments()
    return record
  }

  /** Settled assignments whose report never reached the parent session. */
  undeliveredAssignments() {
    return this.assignments.history.filter(record => !record.deliveredAt)
  }

  /**
   * A child that stops heartbeating is lost, not silent. A host that lists live
   * children can say UNRESPONSIVE (still there, not answering); otherwise
   * WORKER_LOST is the honest verdict.
   */
  sweepAssignments(isLive) {
    const now = Date.now()
    const threshold = now - this.config.staleAfterMs
    const alive = typeof isLive === 'function' ? isLive : null
    const settled = []
    for (const record of [...this.assignments.active]) {
      // A record read back from an earlier host process describes a child that
      // may well still be running: give it the same grace a restored worker
      // gets before declaring it lost.
      if (record.adopted && this.loadedAt && now - this.loadedAt < Company.ADOPTED_GRACE_MS) continue
      const lastBeat = new Date(record.lastHeartbeatAt ?? record.startedAt).getTime()
      if (Number.isFinite(lastBeat) && lastBeat >= threshold) continue
      // A missed heartbeat is an outcome on its own: 6.3 names UNRESPONSIVE for
      // exactly this case, and a host that cannot say whether the child runs is
      // not a reason to leave the record open forever. A host that answers "gone"
      // names the harsher one. `alive` is only consulted for a quiet record.
      const verdict = alive ? alive(record) : undefined
      if (verdict === true && Number.isFinite(lastBeat) && lastBeat >= threshold) continue
      const status = verdict === false ? 'WORKER_LOST' : 'UNRESPONSIVE'
      const result = this.settleAssignment({ assignmentId: record.assignmentId }, {
        status,
        blocker: verdict === false
          ? 'the child disappeared before reporting an outcome'
          : verdict === true
            ? 'the child is alive but stopped reporting progress'
            : 'the child stopped reporting progress and the host does not say whether it is running',
        at: new Date((Number.isFinite(lastBeat) ? lastBeat : now) + this.config.staleAfterMs).toISOString(),
      })
      if (result) settled.push(result)
    }
    return settled
  }

  /** The live CEO notice went out; a retry must not send it twice. */
  markAssignmentNotified(assignmentId) {
    const record = this.assignments.history.find(item => item.assignmentId === assignmentId)
    if (!record || record.notifiedAt) return record ?? null
    record.notifiedAt = this.timestamp()
    this.saveAssignments()
    return record
  }

  /** Mark the report as delivered; a restart reads this back and skips it. */
  markAssignmentDelivered(assignmentId) {
    const record = this.assignments.history.find(item => item.assignmentId === assignmentId)
    if (!record) return null
    record.deliveredAt = record.deliveredAt ?? this.timestamp()
    this.saveAssignments()
    return record
  }

  /** Settled assignments whose report never reached the parent session. */
  undeliveredAssignments() {
    return this.assignments.history.filter(record => !record.deliveredAt)
  }

  /**
   * A child that stops heartbeating is lost, not silent. A host that lists live
   * children can say UNRESPONSIVE (still there, not answering); otherwise
   * WORKER_LOST is the honest verdict.
   */
  sweepAssignments(isLive) {
    const now = this.epoch()
    const threshold = now - this.config.staleAfterMs
    const alive = typeof isLive === 'function' ? isLive : null
    const settled = []
    for (const record of [...this.assignments.active]) {
      // A record read back from an earlier host process describes a child that
      // may well still be running: give it the same grace a restored worker
      // gets before declaring it lost.
      if (record.adopted && this.loadedAt && now - this.loadedAt < Company.ADOPTED_GRACE_MS) continue
      const verdict = alive ? alive(record) : undefined
      const lastBeat = new Date(record.lastHeartbeatAt ?? record.startedAt).getTime()
      if (lastBeat >= threshold && verdict !== false) continue
      // Silence alone is not an outcome. A host that cannot say whether the
      // child is running leaves the record active: the child may still emit
      // `subagent/end`, and settling now would discard the real result.
      if (verdict !== true && verdict !== false) continue
      const status = verdict === false ? 'WORKER_LOST' : 'UNRESPONSIVE'
      const result = this.settleAssignment({ assignmentId: record.assignmentId }, {
        status,
        blocker: status === 'UNRESPONSIVE'
          ? (verdict === true
            ? 'the child is alive but stopped reporting progress'
            : 'the child stopped reporting progress and the host does not say whether it is running')
          : 'the child disappeared before reporting an outcome',
      })
      if (result) settled.push(result)
    }
    return settled
  }

  /**
   * Reclaim slots whose child is gone. `isLive(worker)` answers true (alive),
   * false (definitely gone) or anything else (unknown); an unknown child falls
   * back to the heartbeat age, which is the only evidence left when the host
   * exposes no live-session list.
   *
   * A reclaimed slot is not by itself a failure: only a card that was actually
   * RUNNING lost work. A QUEUED card merely frees its lease and keeps its
   * failure streak untouched.
   */
  /**
   * Grace period a registry read back from disk gets before its workers are
   * treated as gone. Long enough for a live child to emit one progress event
   * after a plugin reload, short enough that a restart does not hold both
   * slots for hours.
   */
  static ADOPTED_GRACE_MS = 90_000

  reconcileWorkers(isLive) {
    const threshold = this.epoch() - this.config.staleAfterMs
    const alive = typeof isLive === 'function' ? isLive : null
    const adoptedExpired = this.epoch() - (this.loadedAt || 0) > Company.ADOPTED_GRACE_MS
    const dead = this.activeWorkers().filter(worker => {
      const verdict = alive ? alive(worker) : undefined
      if (verdict === true) return false
      if (verdict === false) return true
      // A worker restored from disk has no live child in this process, so it
      // is only waiting out the grace period; nothing renews its heartbeat
      // because the ticker skips adopted workers.
      if (worker.adopted) return adoptedExpired
      return new Date(worker.heartbeatAt ?? worker.startedAt).getTime() < threshold
    })
    const reconciled = []
    for (const worker of dead) {
      const released = this.release(worker.id, { status: 'worker-exited' })
      if (!released.released) continue // another path released it first
      this.logEvent('worker/exited', { workerId: worker.id, agentId: worker.agentId, taskId: worker.taskId, sessionId: worker.sessionId, childId: worker.childId }, 'controller')
      if (worker.taskId) {
        const task = this.getTask(worker.taskId)
        // A reservation without a lock id proves nothing about the lease, so it
        // must not drop whoever holds the card now (a newer worker may).
        if (worker.claimLock) this.clearClaim(task ?? { id: worker.taskId }, worker.claimLock)
        if (task?.status === 'RUNNING') this.recordFailure(worker.taskId, 'worker-exited')
      }
      reconciled.push(released.worker)
    }
    return reconciled
  }

  /**
   * Free any slot whose card is no longer running. A worker only makes sense
   * while its task is RUNNING or ASSIGNED: a card the CEO finished, cancelled
   * or sent back to the queue must not keep a slot, or the board says one
   * thing and the pool another. This is the deterministic half of liveness;
   * `reconcileWorkers` covers a child that vanished mid-run.
   */
  releaseClosedWorkers() {
    const released = []
    for (const worker of this.activeWorkers()) {
      const task = worker.taskId ? this.getTask(worker.taskId) : null
      if (task && (task.status === 'RUNNING' || task.status === 'ASSIGNED')) continue
      const result = this.release(worker.id, { status: task ? `task-${task.status.toLowerCase()}` : 'task-missing' })
      if (!result.released) continue
      this.logEvent('worker/closed', { workerId: worker.id, taskId: worker.taskId, status: task?.status ?? null }, 'controller')
      released.push(result.worker)
    }
    return released
  }

  /** Count one failure, requeue while under the limit and block at it. */
  recordFailure(taskId, blocker = 'failed') {
    const task = this.getTask(taskId)
    if (!task) return null
    return this.updateTask(taskId, {
      status: 'QUEUED',
      blocker,
      consecutiveFailures: (task.consecutiveFailures ?? 0) + 1,
    }, 'controller')
  }

  // ------------------------------------------------------------- claim lease

  /**
   * Take a lease on a task before spawning it. The compare-and-set is an
   * exclusive lock file: `writeFile(..., { flag: 'wx' })` lets exactly one
   * writer create it, so two pumps that both read a free task cannot both win.
   * The task record only mirrors the lease for the board; the lock file is the
   * authority, which is why a stale in-memory task cannot be claimed again.
   *
   * Async on purpose: concurrent claims interleave at the await inside the
   * create, so the loser observes EEXIST instead of overwriting the winner.
   *
   * Resolves to true when the caller now owns the lease, and to
   * `{ ok: false, reason }` when another holder has it.
   */
  async claimTask(taskId, lockId) {
    const id = String(taskId)
    const taskFile = join(this.dir.tasks, `${id}.json`)
    const task = readJson(taskFile, null)
    if (!task) return { ok: false, reason: 'task-not-found' }
    ensureDir(this.dir.claims)
    const lockFile = join(this.dir.claims, `${id}.lock`)
    const lock = lockId ?? `claim_${randomUUID().slice(0, 10)}`
    const expires = this.epoch() + this.config.claimTtlMs
    let takeovers = 0
    for (let attempt = 0; attempt < 16; attempt += 1) {
      if (await this.createClaim(lockFile, lock, expires)) {
        this.publishClaim(id, taskFile, lock, expires)
        this.logEvent('claim/acquired', { taskId: id, lockId: lock, expires }, 'controller')
        return true
      }
      const lease = readJson(lockFile, null)
      const holder = typeof lease?.lockId === 'string' ? lease.lockId : null
      const until = Number(lease?.expires ?? 0)
      // A lock we cannot read is held, not free: never steal on a guess. If it
      // vanished between the create and this read, racing the create is safe.
      if (!holder) {
        const held = this.heldClaim(id, lock, lockFile)
        if (held) return held
        continue
      }
      if (holder === lock) {
        // Our own lease, re-entered after a crash between create and publish.
        this.publishClaim(id, taskFile, lock, until || expires)
        return true
      }
      if (until > this.epoch()) {
        const held = this.heldClaim(id, lock, lockFile)
        if (held) return held
        continue
      }
      if (takeovers >= 4) break
      // Re-read before the rename so only the lease this iteration saw is
      // stolen; a writer that refreshed it meanwhile wins.
      const current = readJson(lockFile, null)
      if (current?.lockId !== holder || Number(current?.expires ?? 0) !== until) continue
      try {
        renameSync(lockFile, `${lockFile}.stale-${randomUUID().slice(0, 8)}`)
      } catch {
        continue // another process took it; the next read decides
      }
      takeovers += 1
      this.logEvent('claim/expired', { taskId: id, lockId: lock, expired: holder, expires: until }, 'controller')
      // The exclusive create is retried immediately, in this same iteration.
      // Losing it means a third writer appeared: that is a fresh read, never a
      // consumed retry, and the answer must name that holder.
      if (await this.createClaim(lockFile, lock, expires)) {
        this.publishClaim(id, taskFile, lock, expires)
        this.logEvent('claim/acquired', { taskId: id, lockId: lock, expires }, 'controller')
        return true
      }
      const fresh = readJson(lockFile, null)
      const freshHolder = typeof fresh?.lockId === 'string' ? fresh.lockId : null
      if (!freshHolder) {
        const held = this.heldClaim(id, lock, lockFile)
        if (held) return held
        continue
      }
      if (freshHolder === lock) {
        this.publishClaim(id, taskFile, lock, Number(fresh.expires ?? 0) || expires)
        return true
      }
      if (Number(fresh.expires ?? 0) > this.epoch()) {
        const held = this.heldClaim(id, lock, lockFile)
        if (held) return held
        continue
      }
      // The new holder's lease is already expired: the next iteration may take
      // it over, still inside the takeover budget.
    }
    // The takeover budget is spent, so no answer may assume the file is gone.
    // A final exclusive create either wins the lease or loses to a holder that
    // is provably on disk; only then may the caller be told "held".
    if (await this.createClaim(lockFile, lock, expires)) {
      this.publishClaim(id, taskFile, lock, expires)
      this.logEvent('claim/acquired', { taskId: id, lockId: lock, expires }, 'controller')
      return true
    }
    return this.heldClaim(id, lock, lockFile) ?? { ok: false, reason: 'claim-contended' }
  }

  /** One exclusive lock-file create: true only for the writer that won it. */
  async createClaim(lockFile, lock, expires) {
    try {
      await writeFileAsync(lockFile, `${JSON.stringify({ lockId: lock, expires })}\n`, { flag: 'wx' })
      return true
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error
      return false
    }
  }

  /**
   * The only truthful "held" answer: the lock file exists right now, and the
   * result names whoever is on disk. Null means it vanished between the failed
   * create and this check, so racing the exclusive create is safe.
   */
  heldClaim(taskId, lockId, lockFile) {
    if (!existsSync(lockFile)) return null
    const lease = readJson(lockFile, null)
    const heldBy = typeof lease?.lockId === 'string' ? lease.lockId : null
    const expires = Number(lease?.expires ?? 0)
    const result = { ok: false, reason: 'claim-held' }
    if (heldBy) result.heldBy = heldBy
    if (expires) result.expires = expires
    this.logEvent('claim/denied', {
      taskId,
      lockId,
      reason: heldBy ? 'claim-held' : 'unreadable-lease',
      ...(heldBy ? { heldBy } : {}),
      ...(expires ? { expires } : {}),
    }, 'controller')
    return result
  }

  /** Mirror a lease into the task record so the board and API can see it. */
  publishClaim(taskId, taskFile, lock, expires) {
    const task = readJson(taskFile, null)
    if (!task) return
    const next = { ...task, claimLock: lock, claimExpires: expires }
    writeJson(taskFile, next)
    this.tasks.set(taskId, next)
  }

  /**
   * Drop a lease only for the actor that holds it. A stale copy, a controller
   * that forgot the holder id or any other actor is a no-op: the live holder
   * keeps the lock file and the task mirror.
   */
  clearClaim(task, lockId) {
    if (!task?.id || !lockId) return false
    const id = String(task.id)
    const taskFile = join(this.dir.tasks, `${id}.json`)
    const current = readJson(taskFile, null) ?? task
    const lockFile = join(this.dir.claims, `${id}.lock`)
    const lease = readJson(lockFile, null)
    const mirror = current.claimLock ?? null
    const holder = lease?.lockId ?? null
    if (!mirror && !holder) return false
    if ((mirror && mirror !== lockId) || (holder && holder !== lockId)) return false
    if (existsSync(taskFile)) {
      const next = { ...current, claimLock: null, claimExpires: null }
      writeJson(taskFile, next)
      this.tasks.set(id, next)
    }
    this.dropClaimFile(id)
    this.logEvent('claim/released', { taskId: id, lockId }, 'controller')
    return true
  }

  /** Drop the lease; without the owner id the call is refused. */
  releaseClaim(taskId, lockId) {
    if (!lockId) return false
    const id = String(taskId)
    const task = readJson(join(this.dir.tasks, `${id}.json`), null)
    return this.clearClaim(task ?? { id }, lockId)
  }

  /** Extend a live lease on its owner's behalf (progress, heartbeat, updates). */
  refreshClaim(taskId, lockId) {
    const id = String(taskId)
    const lockFile = join(this.dir.claims, `${id}.lock`)
    const lease = readJson(lockFile, null)
    if (!lease?.lockId) return false
    if (lockId && lease.lockId !== lockId) return false
    const expires = this.epoch() + this.config.claimTtlMs
    writeFileSync(lockFile, `${JSON.stringify({ lockId: lease.lockId, expires })}\n`, 'utf8')
    const taskFile = join(this.dir.tasks, `${id}.json`)
    const task = readJson(taskFile, null)
    if (task) {
      const next = { ...task, claimExpires: expires }
      writeJson(taskFile, next)
      this.tasks.set(id, next)
    }
    this.logEvent('claim/refreshed', { taskId: id, lockId: lease.lockId, expires }, 'controller')
    return true
  }

  /** Remove the lock file; the task record is cleared by the callers. */
  dropClaimFile(taskId) {
    const lockFile = join(this.dir.claims, `${String(taskId)}.lock`)
    if (!existsSync(lockFile)) return false
    try {
      unlinkSync(lockFile)
      return true
    } catch {
      return false
    }
  }

  staleWorkers() {
    const threshold = this.epoch() - this.config.staleAfterMs
    return this.activeWorkers().filter(worker => new Date(worker.heartbeatAt ?? worker.startedAt).getTime() < threshold)
  }

  markStale(workerId, reason = 'stale') {
    const worker = this.workers.active.find(item => item.id === workerId)
    if (!worker) return null
    worker.status = 'stale'
    worker.staleReason = reason
    this.saveWorkers()
    this.logEvent('worker/stale', { workerId, reason }, 'controller')
    return worker
  }

  reconcileQueue() {
    for (const task of this.tasks.values()) {
      if (task.status === 'QUEUED' || (task.status === 'RUNNING' && task.sessionId && this.workers.active.every(worker => worker.taskId !== task.id))) {
        // A running task without a slot was interrupted; hand it back to the queue.
        if (task.status === 'RUNNING') this.updateTask(task.id, { status: 'QUEUED', blocker: 'recovered-interrupted-run' }, 'recovery')
      }
    }
  }

  nextQueued(filter = {}) {
    const rank = { high: 0, normal: 1, low: 2 }
    const ready = this.listTasks({ ...filter, status: 'QUEUED' })
      // A record written before these fields existed is still dispatchable:
      // no dependencies means ready, and an absent timestamp sorts first.
      .filter(task => (task.dependencies ?? []).every(id => this.getTask(id)?.status === 'COMPLETED'))
    ready.sort((a, b) => (rank[a.priority] ?? 1) - (rank[b.priority] ?? 1)
      || String(a.createdAt ?? '').localeCompare(String(b.createdAt ?? '')))
    return ready[0] ?? null
  }

  stats() {
    const tasks = [...this.tasks.values()].filter(task => this.ownsRecord(task))
    const count = status => tasks.filter(task => task.status === status).length
    const active = this.activeWorkers()
    return {
      company: { maxWorkers: this.config.maxWorkers, activeWorkers: active.length, availableSlots: this.availableSlots(), queued: count('QUEUED'), pending: count('PENDING'), running: count('RUNNING'), blocked: count('BLOCKED'), review: count('REVIEW_REQUIRED'), completed: count('COMPLETED'), failed: count('FAILED'), cancelled: count('CANCELLED') },
      workers: active.map(worker => ({ ...worker })),
      agents: this.listAgents().map(agent => ({ id: agent.id, name: agent.name, role: agent.role, department: agent.department, enabled: agent.enabled, model: agent.model, active: active.some(worker => worker.agentId === agent.id) })),
      config: this.config,
      events: this.listEvents(30),
    }
  }

  // -------------------------------------------------------------------- memory

  memoryPath(scope, id) {
    if (scope === 'company') return join(this.dir.memory, 'company.md')
    if (scope === 'ceo') return join(this.dir.memory, 'ceo.md')
    if (scope === 'project') return join(this.dir.memory, 'projects', `${safeName(id, 'default')}.md`)
    if (scope === 'agent') return join(this.dir.memory, 'agents', `${safeName(id, 'unknown')}.md`)
    if (scope === 'session') return join(this.dir.memory, 'sessions', `${safeName(id, 'unknown')}.md`)
    throw new Error(`unknown memory scope "${scope}"`)
  }

  readMemory(scope, id) {
    const path = this.memoryPath(scope, id)
    try {
      return readFileSync(path, 'utf8')
    } catch {
      return ''
    }
  }

  writeMemory(scope, id, content, actor = 'owner') {
    // A company/CEO entry has no id. `undefined` cannot be stored or answered
    // losslessly, so the scope-level entry records `null` instead.
    const entryId = id ?? null
    const path = this.memoryPath(scope, entryId)
    ensureDir(join(path, '..'))
    if (existsSync(path)) {
      const previous = readFileSync(path, 'utf8')
      writeJson(join(this.dir.history, `memory-${scope}-${safeName(entryId, 'global')}-${Date.now()}.json`), { at: nowIso(), scope, id: entryId, previous })
    }
    writeFileSync(path, String(content ?? ''), 'utf8')
    this.logEvent('memory/updated', { scope, id: entryId, bytes: String(content ?? '').length }, actor)
    return { scope, id: entryId, bytes: String(content ?? '').length }
  }

  appendMemory(scope, id, content, actor = 'agent') {
    const current = this.readMemory(scope, id)
    const block = String(content ?? '').trim()
    if (!block) return { scope, id: id ?? null, bytes: current.length }
    const next = `${current}${current.endsWith('\n') || current.length === 0 ? '' : '\n'}\n- ${block}\n`
    return this.writeMemory(scope, id, next, actor)
  }

  listMemory() {
    const read = (scope, id) => ({ scope, id, bytes: this.readMemory(scope, id).length })
    const result = [read('company', null), read('ceo', null)]
    for (const agent of this.agents.values()) result.push(read('agent', agent.id))
    for (const project of existsSync(join(this.dir.memory, 'projects')) ? readdirSync(join(this.dir.memory, 'projects')) : []) {
      if (project.endsWith('.md')) result.push(read('project', project.slice(0, -3)))
    }
    for (const session of existsSync(join(this.dir.memory, 'sessions')) ? readdirSync(join(this.dir.memory, 'sessions')) : []) {
      if (session.endsWith('.md')) result.push(read('session', session.slice(0, -3)))
    }
    return result
  }
}

export function createCompany(options = {}) {
  return new Company(options).init()
}
