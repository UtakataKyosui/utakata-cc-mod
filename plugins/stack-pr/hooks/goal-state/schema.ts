export const STATUSES = ['pending', 'running', 'blocked', 'failed', 'needs_recheck', 'done'] as const
export type Status = (typeof STATUSES)[number]

export type Artifact = { path: string }
export type Verification = {
  command: string
  result: 'pass' | 'fail'
  at: string
  rev?: string
  /** 検証時点のファイル指紋。照合で現在の指紋と比べる */
  sealed: Record<string, string>
}
export type Task = {
  id: string
  title: string
  status: Status
  deps: string[]
  artifacts: Artifact[]
  verification?: Verification
  note: string
  updatedAt: string
  interruptedAt?: string
}

export type Limit = 'time' | 'concurrent' | 'spawns' | 'retries'
export type GoalStatus = 'running' | 'limit' | 'stopped'

export type AgentRec = { id: string; type: string; model?: string; startedAt: number; result?: string; description?: string }
export type DeniedRec = { at: number; type: string; limit: Limit | 'stopped'; description?: string }

export type Usage = {
  turns: number
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  byModel: Record<string, { input: number; output: number }>
}

export type Budget = {
  id: string
  sessionId: string
  startedAt: number
  status: GoalStatus
  haltReason?: Limit
  haltedAt?: number
  // 再開時の基準点。上限は基準点からの増分で判定する
  base: { at: number; spawns: number; retries: number }
  spawns: number
  retries: number
  seen: Record<string, number>
  agents: AgentRec[]
  denied: DeniedRec[]
  usage: Usage
}

const SECRET_PATTERNS: readonly RegExp[] = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g,
  /\b(?:sk|pk|rk)-[A-Za-z0-9_-]{16,}/g,
  /\bgh[pousr]_[A-Za-z0-9]{20,}/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}/g,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{16,}/gi,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]*/g,
  /\b[A-Fa-f0-9]{40,}\b/g,
  /[A-Za-z0-9+/]{40,}={0,2}/g,
]
const KEY_VALUE = /((?:password|passwd|secret|token|api[_-]?key|apikey|authorization|credential)s?["']?\s*[:=]\s*)(["']?)[^\s"',;]+/gi

export const redact = (text: string) => {
  let out = text
  for (const p of SECRET_PATTERNS) out = out.replace(p, '[REDACTED]')
  return out.replace(KEY_VALUE, '$1$2[REDACTED]')
}

/** 秘密値を伏せ、改行を潰して上限で切る。会話全文の丸ごと保存を避ける */
export const clean = (text: unknown, max: number) => {
  const flat = redact(String(text ?? '')).replace(/\s+/g, ' ').trim()
  return flat.length > max ? `${flat.slice(0, max)}…` : flat
}

export type Condition = { id: string; taskId: string; argv: string[]; required: boolean }
export type ConditionChange = { revision: number; before: Condition[]; after: Condition[]; reason: string }
export type Layer = {
  id: string; dependsOn: string[]; base: string; head: string; verified: boolean
  branch: string; taskIds: string[]; scope: string[]
  checks?: { argv: string[]; exitCode: number; at: string }[]
}
export type WorkspaceTask = {
  id: string; scope: string[]; base: string; path: string; branch: string
  state: 'working' | 'ready' | 'blocked' | 'integrated' | 'verified'
  layerId?: string
}
export type GoalState = {
  schema: 1
  id: string
  revision: number
  objective: string
  phase: 'planning' | 'implementing' | 'verifying' | 'done'
  conditionRevision: number
  conditions: Condition[]
  tasks: Task[]
  issues: string[]
  workspaceTasks: WorkspaceTask[]
  layers: Layer[]
  reviewBase?: string
  conditionChanges?: ConditionChange[]
  reviewReasons?: { fingerprint: string; paths: Record<string, string> }
  review?: {
    fingerprint: string; conditions: string; status: 'pending' | 'passed' | 'failed'; attempts: number; reason: string
    verification?: string; confirmations?: Record<string, string>; unresolved?: string
  }
  budget?: Budget
}

/** Goal 作成時のレビュー欄。change-review:reviewer の結果だけが passed にできる。 */
export const PENDING_REVIEW: NonNullable<GoalState['review']> = {
  status: 'pending', attempts: 0, conditions: '', fingerprint: '', reason: '独立レビュー未実施',
}

const strings = (v: unknown): v is string[] => Array.isArray(v) && v.every(x => typeof x === 'string')
export const count = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0
export const goalId = (v: unknown): v is string => typeof v === 'string' && /^g-[a-z0-9]+-[a-z0-9]+$/.test(v)
export const gitOid = (v: unknown): v is string => typeof v === 'string' && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(v)
const stringRecord = (v: unknown) => v && typeof v === 'object' && !Array.isArray(v) &&
  Object.values(v).every(s => typeof s === 'string' && s.trim() !== '')

export function validConditions(raw: unknown, tasks: Task[]): raw is Condition[] {
  return Array.isArray(raw) && raw.length <= 20 && raw.every((c, i) =>
    c && typeof c.id === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,39}$/.test(c.id) &&
    raw.findIndex(x => x.id === c.id) === i && tasks.some(t => t.id === c.taskId) &&
    typeof c.required === 'boolean' && strings(c.argv) && c.argv.length <= 64 && c.argv[0]?.trim() &&
    c.argv.every((a: string) => a.length <= 1024 && !a.includes('\0') && redact(a) === a) &&
    redact(c.argv.join(' ')) === c.argv.join(' '))
}

function validBudget(b: any, id: string) {
  return b && b.id === id && ['running', 'stopped', 'limit'].includes(b.status) &&
    [b.startedAt, b.spawns, b.retries, b.base?.at, b.base?.spawns, b.base?.retries, b.usage?.turns,
      b.usage?.input, b.usage?.output, b.usage?.cacheRead, b.usage?.cacheWrite].every(count) &&
    b.base.spawns <= b.spawns && b.base.retries <= b.retries && b.seen && Object.values(b.seen).every(count) &&
    b.usage.byModel && Array.isArray(b.agents) && Array.isArray(b.denied)
}

export function validGoal(g: GoalState, id: string): boolean {
  return g?.schema === 1 && g.id === id && count(g.revision) && typeof g.objective === 'string' &&
    ['planning', 'implementing', 'verifying', 'done'].includes(g.phase) && strings(g.issues) &&
    Array.isArray(g.tasks) && g.tasks.length <= 100 && g.tasks.every(t =>
      t && typeof t.id === 'string' && typeof t.title === 'string' && STATUSES.includes(t.status) &&
      strings(t.deps) && t.deps.every(d => g.tasks.some(x => x?.id === d)) &&
      Array.isArray(t.artifacts) && t.artifacts.every(a => a && typeof a.path === 'string' &&
        !a.path.startsWith('/') && !a.path.includes('\\') && !a.path.split('/').includes('..')) &&
      (!t.verification || (t.verification.sealed && typeof t.verification.command === 'string'))) &&
    count(g.conditionRevision) && validConditions(g.conditions, g.tasks) &&
    Array.isArray(g.layers) && g.layers.every(l => l && typeof l.verified === 'boolean' && strings(l.dependsOn) && strings(l.taskIds) && strings(l.scope)) &&
    Array.isArray(g.workspaceTasks) && g.workspaceTasks.every(w => w && typeof w.path === 'string' && strings(w.scope)) &&
    (g.reviewBase === undefined || gitOid(g.reviewBase)) &&
    (g.conditionChanges === undefined || (Array.isArray(g.conditionChanges) && g.conditionChanges.every(c =>
      c && count(c.revision) && c.revision <= g.conditionRevision && Array.isArray(c.before) && Array.isArray(c.after) &&
      typeof c.reason === 'string' && c.reason.trim() !== ''))) &&
    (g.reviewReasons === undefined || (g.reviewReasons && typeof g.reviewReasons.fingerprint === 'string' && stringRecord(g.reviewReasons.paths))) &&
    (g.review === undefined || (g.review && ['pending', 'passed', 'failed'].includes(g.review.status) && count(g.review.attempts) &&
      typeof g.review.fingerprint === 'string' && typeof g.review.conditions === 'string' && typeof g.review.reason === 'string' &&
      (g.review.verification === undefined || gitOid(g.review.verification)) &&
      (g.review.unresolved === undefined || typeof g.review.unresolved === 'string') &&
      (g.review.confirmations === undefined || stringRecord(g.review.confirmations)))) &&
    (g.budget === undefined || validBudget(g.budget, id))
}
