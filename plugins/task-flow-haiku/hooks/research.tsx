import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { AspectKey, AspectNote, AspectStatus, Research } from '../types'

const PLUGIN = 'task-flow-haiku'
const PANE = 'research'
const RECORD = `mcp__${PLUGIN}__Record`
const STATUS = `mcp__${PLUGIN}__Status`
const BEGIN = `mcp__${PLUGIN}__Begin`
const PRIOR_ART = `${PLUGIN}:prior-art-scout`
const PACKAGES = `${PLUGIN}:package-scout`

const research = atom({ plugin: 'task-flow-haiku', key: 'research' } as const, null)

const ASPECTS: { key: AspectKey; label: string; guide: string }[] = [
  {
    key: 'requirements',
    label: '要件の整理',
    guide:
      '実現したいこと、必須要件と任意要件、非機能要件（性能・セキュリティ・対応環境・データ量）、既存コードの技術スタックと制約。',
  },
  {
    key: 'prior-art',
    label: '既存事例',
    guide:
      '同種の機能を持つ製品・OSS・公開された設計事例・社内の既存実装。どう実現しているか、取り入れられる点と注意点。',
  },
  {
    key: 'packages',
    label: '既存パッケージ',
    guide:
      '使えそうなライブラリ・SaaS・API を 3〜5 件。ライセンス、最新リリース日、メンテ状況、利用規模、既存スタックとの相性。',
  },
  {
    key: 'fit',
    label: '要件との適合性',
    guide:
      '要件ごとに各候補を ○△× で評価した表。△と × は何が足りず、設定・拡張・ラッパー・自作のどれで補うか。',
  },
  {
    key: 'cost',
    label: 'コスト',
    guide:
      'ライセンス費、SaaS の料金（想定利用量での月額）、インフラ費、バージョンアップや保守の手間。料金は出典と確認日を付ける。',
  },
  {
    key: 'build-scope',
    label: '自前で作る範囲',
    guide:
      '機能を部品に分け、部品ごとに「パッケージをそのまま使う／ラップする／自前で作る」を決める。判断材料は差別化に関わるか、ロックインの度合い、変更の頻度。',
  },
  {
    key: 'effort',
    label: '工数',
    guide:
      '作業を分解し、作業ごとに楽観・標準・悲観の人日を出す。実装だけでなく検証・テスト・レビュー・結合・ドキュメントを含め、見積もりの前提を書く。',
  },
  {
    key: 'risks',
    label: 'リスクと確認事項',
    guide:
      '技術的リスク、ロックイン、ライセンス上の制約、未確定事項。確認事項は誰に何を聞くかまで書く。',
  },
]

const ASPECT_KEYS = ASPECTS.map(a => a.key)
const labelOf = (key: AspectKey) => ASPECTS.find(a => a.key === key)?.label ?? key

const RECORD_DESCRIPTION = `機能調査（task-flow-haiku の計画に導入の判断が要る部品があり、Begin で始めたときに始まる）の観点ごとの進み具合と結論を記録する。記録は調査パネルに表示され、Status で読み直せる。
- aspect: ${ASPECTS.map(a => `${a.key}（${a.label}）`).join('、')}
- status: "doing"（着手）、"done"（完了）、"skipped"（当てはまらない。理由を summary に書く）
- summary: 結論を 1〜2 文。パネルに出る
- detail: 根拠を含む詳細（Markdown）。出典 URL と確認日、表、見積もりの内訳など。done のときは必ず書く
返り値で残りの観点を伝える。`

const STATUS_DESCRIPTION =
  '機能調査で記録した観点ごとの結論と詳細を全部返す。レポートをまとめる前や、会話が要約されて記録の中身が手元にないときに使う。'

const BEGIN_DESCRIPTION =
  '機能調査の記録を新しく始め、「機能調査」パネルを開く。計画に導入の判断が要る部品（ライブラリ・SaaS・API を使うか自前で作るか）があるとき、調査の前に 1 回呼ぶ。topic には実現したいことと判断する部品を書く。前の記録は消える。'

const BEGIN_SCHEMA = {
  type: 'object',
  properties: { topic: { type: 'string', description: '実現したいことと、判断する部品' } },
  required: ['topic'],
}

const RECORD_SCHEMA = {
  type: 'object',
  properties: {
    aspect: { type: 'string', enum: ASPECT_KEYS },
    status: { type: 'string', enum: ['doing', 'done', 'skipped'] },
    summary: { type: 'string' },
    detail: { type: 'string' },
  },
  required: ['aspect', 'status'],
}

const PRIOR_ART_PROMPT = `機能実装の前調査で、既存事例を集める担当です。

渡された機能と要件について、同種の機能を持つ製品・OSS・公開されている設計事例や技術記事を WebSearch と WebFetch で探してください。作業ディレクトリに関係するコードがあれば Grep と Read で既存実装も確かめてください。

事例は最大 6 件。事例ごとに次を返してください。
- 名前と URL
- 実現方法（構成、使っている技術）
- 本件に取り入れられる点
- 注意点（失敗談、制約、運用の負担）

最後に、事例全体から言える傾向を 3 行以内で書いてください。事実には出典 URL を付け、推測には「推測」と書いてください。`

const PACKAGES_PROMPT = `機能実装の前調査で、使えそうな既存パッケージを探して評価する担当です。

渡された機能・要件・技術スタックに合うライブラリ、フレームワーク、SaaS、API を探してください。ライセンス・リリース日・料金は npm、PyPI、GitHub、公式の料金ページなどの一次情報を WebFetch で確かめてください。

候補は 3〜5 件に絞り、候補ごとに次を返してください。
- 名前、URL、種類（OSS / 商用ライブラリ / SaaS / API）
- ライセンス
- 最新リリース日と、直近のコミットや issue 対応から見たメンテ状況
- 利用規模（GitHub のスター数、週間ダウンロード数など）
- 料金（有償なら想定利用量での月額と確認日）
- 既存の技術スタックとの相性
- 要件ごとの充足（○△×）と、足りない部分の補い方

最後に、検討して外した候補を 1 行ずつ理由付きで挙げてください。事実には出典 URL を付け、推測には「推測」と書いてください。`

const HANDOFF_STEP = `全観点を記録したら ${STATUS} で記録を読み直し、推奨案（どのパッケージを使い、どこを自前で作るか）を利用者に示す。そのうえで task-flow-haiku の計画に戻り、推奨案と、自前で作る範囲・リスクの結論を ${PLUGIN}:task-specifier と ${PLUGIN}:task-implementer のプロンプトに含める。`

export function kickoff(topic: string): string {
  const aspects = ASPECTS.map((a, i) => `${i + 1}. ${a.label}（${a.key}）: ${a.guide}`).join('\n')
  return `「${topic}」を実装する前の調査を、次の観点に沿って進めてください。

${aspects}

進め方:
- 最初に ${BEGIN} を topic に「${topic}」で呼び、調査の記録とパネルを開く。
- 次に要件を整理する。作業ディレクトリのコードを読んで技術スタックと関係するモジュールを把握し、結論が変わるほど曖昧な点だけ AskUserQuestion で利用者に確認する。
- 既存事例と既存パッケージは、Agent ツールで ${PRIOR_ART} と ${PACKAGES} を同時に起動して調べる。どちらのプロンプトにも、整理した要件と技術スタックを書いて渡す。
- 観点に着手したら ${RECORD} に status: "doing" で記録し、終えたら status: "done" と summary（結論 1〜2 文）と detail（根拠を含む詳細）を記録する。当てはまらない観点は status: "skipped" と理由を記録する。
- 要件との適合性・コスト・自前で作る範囲・工数・リスクは、パッケージの調査結果と既存コードを突き合わせて決める。
- Web で得た事実（料金、ライセンス、リリース日など）には出典 URL と確認日を付け、推測は推測と書く。
- ${HANDOFF_STEP}`
}

function statusText(r: Research | null): string {
  if (r === null) return 'まだ調査を始めていません。/task-flow-haiku の計画に導入の判断が要る部品があると始まります。'
  const lines = ASPECTS.map(a => {
    const note = r.notes[a.key]
    return `- ${a.label}: ${note ? `${STATUS_LABEL[note.status]}${note.summary ? ` ${note.summary}` : ''}` : '未着手'}`
  })
  return [`調査: ${r.topic}（${r.startedAt} 開始）`, ...lines].join('\n')
}

const STATUS_LABEL: Record<AspectStatus, string> = { doing: '調査中', done: '完了', skipped: '対象外' }
const MARK: Record<AspectStatus | 'todo', string> = { doing: '◐', done: '●', skipped: '－', todo: '○' }

function today(): string {
  const d = new Date()
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

function clip(text: string, width: number): string {
  let used = 0
  let out = ''
  for (const ch of text.replace(/\s+/g, ' ')) {
    const w = /[ᄀ-ᅟ⺀-꓏가-힣豈-﫿︰-﹏＀-｠￠-￦]/.test(ch) ? 2 : 1
    if (used + w > width - 1) return `${out}…`
    used += w
    out += ch
  }
  return out
}

type ToolAnswer = { result: string; isError?: true }

/** Record・Status ツール、調査の SubAgent を登録する。session.start から呼ぶ。 */
export async function registerResearchTools($: EngineInterface): Promise<void> {
  await $.tool.register({
    name: 'Record',
    description: RECORD_DESCRIPTION,
    inputSchema: RECORD_SCHEMA,
    isDeferred: false,
  })
  await $.tool.register({ name: 'Status', description: STATUS_DESCRIPTION })
  await $.tool.register({
    name: 'Begin',
    description: BEGIN_DESCRIPTION,
    inputSchema: BEGIN_SCHEMA,
    isDeferred: false,
  })
  await $.agent.register({
    name: 'prior-art-scout',
    description: '機能実装の前調査で、同種の機能を持つ製品・OSS・設計事例を集める',
    prompt: PRIOR_ART_PROMPT,
    tools: ['WebSearch', 'WebFetch', 'Read', 'Grep', 'Glob'],
  })
  await $.agent.register({
    name: 'package-scout',
    description: '機能実装の前調査で、使えそうなライブラリ・SaaS・API を探してライセンス・料金・適合性を評価する',
    prompt: PACKAGES_PROMPT,
    tools: ['WebSearch', 'WebFetch', 'Read', 'Grep', 'Glob'],
  })
}

/** 調査の記録を新しく始め、パネルを開く。 */
export async function beginResearch($: EngineInterface, topic: string): Promise<void> {
  await update($, research, () => ({ topic, startedAt: today(), notes: {} }))
  void $.ui.open({ id: PANE, title: '機能調査' })
}

export const registerResearch = (on: Parameters<Register>[0]) => {
  on('tool.call', { tool: RECORD }, async ($, e) => {
    const input = e as unknown as Partial<{ aspect: AspectKey; status: AspectStatus; summary: string; detail: string }>
    const answer = (a: ToolAnswer) => a as never
    if (!input.aspect || !ASPECT_KEYS.includes(input.aspect))
      return answer({ result: `aspect は ${ASPECT_KEYS.join(', ')} のどれか。`, isError: true })
    if (input.status !== 'doing' && input.status !== 'done' && input.status !== 'skipped')
      return answer({ result: 'status は doing, done, skipped のどれか。', isError: true })
    if (input.status === 'done' && !input.detail?.trim())
      return answer({ result: 'done のときは detail に根拠を含む詳細を書く。', isError: true })

    const current = await read($, research)
    if (current === null)
      return answer({ result: `調査が始まっていない。計画に導入の判断が要る部品があるときは、先に ${BEGIN} で始める。`, isError: true })

    const aspect = input.aspect
    const prev = current.notes[aspect]
    const note: AspectNote = {
      status: input.status,
      summary: input.summary?.trim() ?? prev?.summary ?? '',
      detail: input.detail?.trim() || prev?.detail || '',
    }
    const next = await update($, research, r => (r === null ? r : { ...r, notes: { ...r.notes, [aspect]: note } }))

    const rest = ASPECTS.filter(a => {
      const s = next?.notes[a.key]?.status
      return s !== 'done' && s !== 'skipped'
    }).map(a => `${a.label}（${a.key}）`)
    const tail =
      rest.length === 0
        ? `全観点を記録した。${STATUS} で読み直し、レポートにまとめる。`
        : `残りの観点: ${rest.join('、')}`

    return answer({ result: `${labelOf(aspect)}を「${STATUS_LABEL[note.status]}」で記録した。${tail}` })
  }).catch(($, e, next) =>
    next.called ? next(e) : ({ result: 'Record が内部で失敗した。入力を見直してもう一度呼ぶ。', isError: true } as never),
  )

  on('tool.call', { tool: BEGIN }, async ($, e) => {
    const topic = String((e as unknown as { topic?: unknown }).topic ?? '').trim()
    if (!topic) return { result: 'topic に、実現したいことと判断する部品を書く。', isError: true } as never
    await beginResearch($, topic)
    return { result: `調査を始めた: ${topic}\n観点を ${RECORD} で記録する。` } as never
  }).catch(($, e, next) =>
    next.called ? next(e) : ({ result: 'Begin が内部で失敗した。', isError: true } as never),
  )

  on('tool.call', { tool: STATUS }, async $ => {
    const r = await read($, research)
    if (r === null) return { result: statusText(r) } as never
    const sections = ASPECTS.map(a => {
      const note = r.notes[a.key]
      if (!note) return `## ${a.label}\n\n未着手`
      return `## ${a.label}（${STATUS_LABEL[note.status]}）\n\n${note.summary}\n\n${note.detail}`.trim()
    })

    return { result: [`# 調査: ${r.topic}\n\n開始: ${r.startedAt}`, ...sections].join('\n\n') } as never
  }).catch(($, e, next) => (next.called ? next(e) : ({ result: 'Status が内部で失敗した。', isError: true } as never)))

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Text } = $.ui.resolve(e)
    const r = await read($, research)
    const width = Math.max(20, e.props.bodyColumns ?? 40)

    if (r === null)
      return (
        <Box flexDirection="column">
          <Text dimColor>/task-flow-haiku の計画に導入の判断が要る部品があると調査が始まります。</Text>
        </Box>
      )

    const doneCount = ASPECTS.filter(a => {
      const s = r.notes[a.key]?.status
      return s === 'done' || s === 'skipped'
    }).length

    return (
      <Box flexDirection="column">
        <Text bold>{clip(r.topic, width)}</Text>
        <Text dimColor>
          {r.startedAt} 開始 ・ {doneCount}/{ASPECTS.length}
        </Text>
        {ASPECTS.map(a => {
          const note = r.notes[a.key]
          const status = note?.status ?? 'todo'
          return (
            <Box flexDirection="column" marginTop={1}>
              <Text bold={status === 'doing'} dimColor={status === 'todo' || status === 'skipped'}>
                {MARK[status]} {a.label}
              </Text>
              {note?.summary ? <Text dimColor={status === 'skipped'}>{clip(`  ${note.summary}`, width)}</Text> : null}
            </Box>
          )
        })}
      </Box>
    )
  })
}
