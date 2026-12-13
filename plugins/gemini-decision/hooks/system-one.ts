export const providers = ['ollama', 'localjev', 'workers', 'gemini'] as const
export type Provider = typeof providers[number]
export const models = ['haiku', 'sonnet', 'opus'] as const
export const efforts = ['low', 'medium', 'high', 'xhigh', 'max'] as const
export type Effort = typeof efforts[number]
export type ModelRoute = { model: typeof models[number]; effort: Effort }
type Request = { description: string; prompt: string; subagentType?: string }
type Route = { model: string; effort: Effort }
export type Role = 'implement' | 'review' | 'refute' | 'fix' | 'triage' | 'design'
export type Decision = {
  source: Provider | 'rules'
  role: Role
  risk: 'high' | 'normal'
  model?: string
  effort: Effort
  additionalValidators: ('review' | 'integration')[]
}

export function modelRoute(value: unknown): ModelRoute | undefined {
  const data = value as Partial<ModelRoute> | null | undefined
  const model = models.find(item => item === data?.model)
  const effort = efforts.find(item => item === data?.effort)
  return model === undefined || effort === undefined ? undefined : { model, effort }
}

// All plugins read the same selector. A malformed value must never enable a fallback network.
type Environment = { env: { get: (key: string) => Promise<string | undefined> } }

export async function selected($: Environment, provider: Provider, task: Request, endpoint?: string) {
  try {
    const active = (await $.env.get('UTAKATA_ROUTER')) ?? 'ollama'
    if (active !== provider) return false
    if (provider === 'ollama' || provider === 'localjev') {
      return endpoint !== undefined && /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?\/?$/i.test(endpoint)
    }
    if (await $.env.get('UTAKATA_EGRESS') !== provider) return false
    return !/(?:-----BEGIN .*PRIVATE KEY|\b(?:sk[-_]|rk_|xox[abeprs]-|gh[pousr]_|github_pat_|glpat-|npm_|AKIA)[\w-]{8,}|\bAIza[\w-]{30,}|\bBearer\s+[\w.~+/-]{16,}|\beyJ[\w-]{10,}\.[\w-]{10,}|(?:token|password|passwd|api[_-]?key|authorization|secret)["']?\s*[:=])/i.test(taskText(task))
  } catch { return false }
}

const taskText = (task: Request) => [task.subagentType, task.description, task.prompt].join('\n')
const highRisk = /\b(?:auth(?:entication|ori[sz]ation)?|oauth2?|oidc|sso|permissions?|billing|payments?|migrat(?:e|ions?)|delet(?:e|ions?)|security|drop\s+(?:table|database)|credentials?|secrets?|production\s+(?:deploy\w*|database)|deploy[\s\S]{0,45}\bproduction)\b|認証|権限|決済|削除|移行|秘密|本番/i
const roles = new Set<string>(['implement', 'review', 'refute', 'fix', 'triage', 'design'])

function classifyRole(text: string): Role {
  if (/\b(?:refute|falsify)\b|反証/i.test(text)) return 'refute'
  if (/\b(?:review comments?|review findings?)\b|レビュー指摘/i.test(text)) return 'fix'
  if (/\b(?:review|audit)\b|レビュー|監査/i.test(text)) return 'review'
  if (/\b(?:design|plan)\b|設計|計画/i.test(text)) return 'design'
  if (/\b(?:triage|classify)\b|分類|切り分け/i.test(text)) return 'triage'
  return 'implement'
}

// A provider can suggest a route. Risk and extra checks come from local rules only.
export function advisory(task: Request, suggestion?: Route & { source: Provider; role?: string }): Decision {
  const text = taskText(task)
  const high = highRisk.test(text)
  const role = suggestion?.role
  return {
    source: suggestion?.source ?? 'rules',
    role: role !== undefined && roles.has(role) ? role as Role : classifyRole(text),
    risk: high ? 'high' : 'normal',
    model: suggestion?.model,
    effort: high && (!suggestion || efforts.indexOf(suggestion.effort) < efforts.indexOf('high'))
      ? 'high' : suggestion?.effort ?? 'medium',
    additionalValidators: high ? ['review', 'integration'] : [],
  }
}

type EngineUi = {
  ui: {
    log: (text: string, options: { to: 'debug' }) => unknown
    toast: (text: string) => unknown
  }
}

export function advise($: EngineUi, task: Request, suggestion?: Route & { source: Provider; role?: string }) {
  const result = advisory(task, suggestion)
  try {
    $.ui.log(`System One: source=${result.source} role=${result.role} risk=${result.risk} effort=${result.effort}`, { to: 'debug' })
  } catch {}
  try {
    if (result.additionalValidators.length) $.ui.toast('System One: 追加検証の推奨 ' + result.additionalValidators.join(', '))
  } catch {}
  return result
}
