export const providers = ['ollama', 'localjev', 'workers', 'gemini'] as const
export type Provider = typeof providers[number]
type Request = { description: string; prompt: string }
type Route = { model: string; effort: string }

// All plugins read the same selector. A malformed value must never enable a fallback network.
export async function selected($: any, provider: Provider, task: Request, endpoint?: string) {
  try {
    const active = (await $.env.get('UTAKATA_ROUTER')) ?? 'ollama'
    if (active !== provider) return false
    if (endpoint && /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?\/?$/i.test(endpoint)) return true
    if (provider !== 'workers' && provider !== 'gemini') return false
    if (await $.env.get('UTAKATA_EGRESS') !== provider) return false
    return !/(?:-----BEGIN .*PRIVATE KEY|\b(?:sk[-_]|rk_|xox[abeprs]-|gh[pousr]_|github_pat_|glpat-|npm_|AKIA)[\w-]{8,}|\bAIza[\w-]{30,}|\bBearer\s+[\w.~+/-]{16,}|\beyJ[\w-]{10,}\.[\w-]{10,}|(?:token|password|passwd|api[_-]?key|authorization|secret)["']?\s*[:=])/i.test(task.description + '\n' + task.prompt)
  } catch { return false }
}

// Advisory fields are derived locally. Provider data can never grant permissions or remove checks.
export function advisory<T extends Route>(task: Request, route: T, role = 'implement') {
  const text = task.description + '\n' + task.prompt
  const high = /auth|permission|billing|payment|migration|delete|security|認証|権限|決済|削除|移行|秘密/i.test(text)
  return {
    model: route.model, effort: route.effort, role,
    risk: high ? 'high' : 'normal',
    additionalValidators: high ? ['review', 'integration'] : [],
  }
}

export function advise<T extends Route>($: any, task: Request, route: T, role?: string) {
  const result = advisory(task, route, role)
  if (result.additionalValidators.length) $.ui.toast('System One: 追加検証の推奨 ' + result.additionalValidators.join(', '))
  return result
}
