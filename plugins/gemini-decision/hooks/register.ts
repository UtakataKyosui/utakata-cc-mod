import { advise, selected } from './system-one'
import type { EngineInterface, Register } from 'claude-code'
import { type Decision, type Usage, buildBody, buildRequest, endpoint, formatUsage, gate, pacificDay, parseResponse, pickCandidates, readConfig, readUsage, tick, withinMinute } from './policy'

const KEY = 'usage'
const NAME = 'gemini-decision'

/** 使用量の書き込みを直列にする。複数の SubAgent が同時に終わっても更新を失わない。 */
let writes: Promise<unknown> = Promise.resolve()

async function load($: EngineInterface): Promise<Usage> {
  return readUsage(await $.store.get(KEY), pacificDay(await $.clock.now()))
}

function update($: EngineInterface, fn: (u: Usage) => Usage): Promise<Usage> {
  const next = writes.then(async () => {
    const u = fn(await load($))
    await $.store.set(KEY, u)
    return u
  })
  writes = next.catch(() => undefined)
  return next
}

function log($: EngineInterface, text: string) {
  $.ui.log(`${NAME}: ${text}`, { to: 'debug' })
}

export const register: Register = (on, options) => {
  const cfg = readConfig(options)
  const cooldown = new Map<string, number>()
  const efforts = new Map<string, Decision['effort']>()
  /** 通信中のリクエスト数。同時に起動した SubAgent が上限を超えないよう、使用量に足して判定する。 */
  let pending = 0
  /** このセッションが直近に送ったリクエストの時刻 (1 分あたりの上限の判定用)。 */
  let sent: number[] = []
  /** 認証に失敗したら、設定が直るまでこのセッションでは呼ばない。 */
  let authFailed = false

  on('session.start', async ($, e, next) => {
    await $.command.register({ name: NAME, description: 'Gemini API の決定モデルのリクエスト使用量と状態を表示する' })
    return next(e)
  })

  on('command.run', { command: NAME }, async $ => ({ text: formatUsage(await load($), cfg) }))

  on('agent.spawn', async ($, e, next) => {
    if (!await selected($, 'gemini', e)) return next(e)
    if (e.fork || e.subagentType === 'fork' || e.model !== undefined) return next(e)

    const prompt = buildRequest(e)
    const candidates = cfg.ready && !authFailed ? pickCandidates(cfg.models, cooldown) : []
    tick(cooldown)

    let decision: Decision | undefined
    let used = ''
    for (const model of candidates) {
      const now = await $.clock.now()
      sent = withinMinute(sent, now)
      const current = await load($)
      const g = gate(current, pending, sent.length, cfg)
      if (!g.ok) {
        log($, `skip reason=${g.reason} requests=${current.requests}/${cfg.dailyRequestBudget} lastMinute=${sent.length}/${cfg.requestsPerMinute}`)
        break
      }

      // 予約は、使用量の書き込みが終わるまで手放さない。手放すのが早いと、書き込み前に始まった SubAgent が上限を超える
      pending += 1
      sent.push(now)
      try {
        let status = 0
        let text = ''
        try {
          const res = await $.http.fetch(endpoint(model), {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'x-goog-api-key': cfg.apiKey },
            body: buildBody(prompt),
            timeoutMs: cfg.timeoutMs,
          })
          status = res.status
          text = res.text
        } catch {
          // タイムアウトなど、応答を受け取れなかった場合。Google 側で処理された可能性があるので、1 リクエストとして数える
        }

        if (status === 0) {
          await update($, u => ({ ...u, requests: u.requests + 1 }))
          log($, `fail model=${model} reason=unreachable in=${prompt.length}`)
          cooldown.set(model, cfg.skipCalls)
          continue
        }

        const parsed = parseResponse(status, text)
        // 上限の超過 (429) は Google 側で数えられないので足さない。それ以外の応答は 1 リクエストとして数える
        const counted = status === 429 ? 0 : 1
        if (parsed.ok) {
          const after = await update($, u => ({ ...u, requests: u.requests + counted, calls: u.calls + 1 }))
          log($, `ok model=${model} requests=${after.requests} in=${prompt.length}`)
          decision = parsed.decision
          used = model
          break
        }

        log($, `fail model=${model} reason=${parsed.failure} status=${status} in=${prompt.length}`)
        await update($, u => ({ ...u, requests: u.requests + counted, exhausted: u.exhausted || parsed.failure === 'exhausted' }))
        if (parsed.failure === 'exhausted') break
        if (parsed.failure === 'auth') {
          authFailed = true
          $.ui.toast(`${NAME}: Gemini API の認証に失敗した。apiKey を確認する`)
          break
        }
        cooldown.set(model, cfg.skipCalls)
      } finally {
        pending -= 1
      }
    }

    const route = advise($, e, decision && { ...decision, source: 'gemini' })
    if (decision === undefined && route.risk !== 'high') return next(e)

    const started = await next(route.model === undefined ? e : { ...e, model: route.model })
    if (started.agentId !== undefined) efforts.set(started.agentId, route.effort)
    if (decision) $.ui.toast(`${NAME}: ${used} → ${route.model} / ${route.effort}`)
    return started
  })

  on('turn.step', async function* ($, e, next) {
    const effort = e.agentId === undefined ? undefined : efforts.get(e.agentId)
    if (effort !== undefined) $.ui.log(`${NAME}: effort ${e.effort ?? '(none)'} -> ${effort}`, { to: 'debug' })
    return yield* next(effort === undefined ? e : { ...e, effort })
  })
}
