import { advise, selected } from './system-one'
import type { EngineInterface, Register } from 'claude-code'
import { type Decision, type Usage, buildBody, buildRequest, endpoint, estimateCost, formatUsage, gate, neurons, parseResponse, pickCandidates, readConfig, readUsage, SYSTEM, tick, utcDay } from './policy'

const KEY = 'usage'
const NAME = 'workers-ai-decision'

/** 使用量の書き込みを直列にする。複数の SubAgent が同時に終わっても更新を失わない。 */
let writes: Promise<unknown> = Promise.resolve()

async function load($: EngineInterface): Promise<Usage> {
  return readUsage(await $.store.get(KEY), utcDay(await $.clock.now()))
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
  /** 通信中の呼び出しの見積り。同時に起動した SubAgent が上限を超えないよう、使用量に足して判定する。 */
  let inflight = 0
  /** 認証に失敗したら、設定が直るまでこのセッションでは呼ばない。 */
  let authFailed = false

  on('session.start', async ($, e, next) => {
    await $.command.register({ name: NAME, description: 'Cloudflare Workers AI の決定モデルの使用量 (Neurons) と状態を表示する' })
    return next(e)
  })

  on('command.run', { command: NAME }, async $ => ({ text: formatUsage(await load($), cfg) }))

  on('agent.spawn', async ($, e, next) => {
    if (!await selected($, 'workers', e)) return next(e)
    if (e.fork || e.subagentType === 'fork' || e.model !== undefined) return next(e)

    const prompt = buildRequest(e)
    const chars = SYSTEM.length + prompt.length
    const candidates = cfg.ready && !authFailed ? pickCandidates(cfg.models, cooldown) : []
    tick(cooldown)

    let decision: Decision | undefined
    let used = ''
    for (const model of candidates) {
      const estimate = estimateCost(model, chars)
      const current = await load($)
      const g = gate({ ...current, neurons: current.neurons + inflight }, estimate, cfg.dailyNeuronBudget)
      if (!g.ok) {
        log($, `skip reason=${g.reason} used=${current.neurons.toFixed(1)} budget=${cfg.dailyNeuronBudget}`)
        break
      }

      // 予約は、使用量の書き込みが終わるまで手放さない。手放すのが早いと、書き込み前に始まった SubAgent が上限を超える
      inflight += estimate
      try {
        let status = 0
        let text = ''
        try {
          const res = await $.http.fetch(endpoint(cfg.accountId, model), {
            method: 'POST',
            headers: { 'content-type': 'application/json', authorization: `Bearer ${cfg.apiToken}` },
            body: buildBody(prompt),
            timeoutMs: cfg.timeoutMs,
          })
          status = res.status
          text = res.text
        } catch {
          // タイムアウトなど、応答を受け取れなかった場合。Cloudflare 側で処理されて消費した可能性があるので、数えない扱いにはしない
        }

        if (status === 0) {
          await update($, u => ({ ...u, neurons: u.neurons + estimate }))
          log($, `fail model=${model} reason=unreachable in=${chars}`)
          cooldown.set(model, cfg.skipCalls)
          continue
        }

        const parsed = parseResponse(status, text)
        if (parsed.ok) {
          const cost = parsed.usage === undefined ? estimate : neurons(model, parsed.usage.input, parsed.usage.output)
          const after = await update($, u => ({ ...u, neurons: u.neurons + cost, calls: u.calls + 1 }))
          log($, `ok model=${model} neurons=${cost.toFixed(2)} total=${after.neurons.toFixed(1)} in=${chars}`)
          decision = parsed.decision
          used = model
          break
        }

        log($, `fail model=${model} reason=${parsed.failure} status=${status} in=${chars}`)
        if (parsed.failure === 'exhausted') {
          await update($, u => ({ ...u, exhausted: true }))
          break
        }
        if (parsed.failure === 'auth') {
          authFailed = true
          $.ui.toast(`${NAME}: Cloudflare の認証に失敗した。accountId と apiToken を確認する`)
          break
        }
        // 形の違う応答でも Neurons は消費されているので、見積り分を数える
        if (parsed.failure === 'invalid') await update($, u => ({ ...u, neurons: u.neurons + estimate }))
        cooldown.set(model, cfg.skipCalls)
      } finally {
        inflight -= estimate
      }
    }

    const route = advise($, e, decision && { ...decision, source: 'workers' })
    if (decision === undefined && route.risk !== 'high') return next(e)

    const started = await next(route.model === undefined ? e : { ...e, model: route.model })
    if (started.agentId !== undefined) efforts.set(started.agentId, route.effort)
    if (decision) $.ui.toast(`${NAME}: ${used.split('/').pop()} → ${route.model} / ${route.effort}`)
    return started
  })

  on('turn.step', async function* ($, e, next) {
    const effort = e.agentId === undefined ? undefined : efforts.get(e.agentId)
    if (effort !== undefined) $.ui.log(`${NAME}: effort ${e.effort ?? '(none)'} -> ${effort}`, { to: 'debug' })
    return yield* next(effort === undefined ? e : { ...e, effort })
  })
}
