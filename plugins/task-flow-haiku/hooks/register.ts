import type { Register } from 'claude-code'

import { kickoff, registerResearch, registerResearchTools } from './research'

const PLUGIN = 'task-flow-haiku'
const PLANNER = `${PLUGIN}:task-planner`
const PLAN_TOOL = `mcp__${PLUGIN}__Plan`

const PLANNER_PROMPT = `あなたはソフトウェア開発タスクを具体化する計画担当です。ファイルは変更しません。
メインエージェントから渡された、利用者のざっくりしたタスクを読み、必要なら Read・Grep・Glob で作業ディレクトリの既存コードを確かめ、次の見出しで Markdown として返してください。見出しの名前と順番は変えません。

## ゴール
このタスクを通して実現したいこと(1〜2 文)

## 調査するべきこと
実装の前に調べる、具体的な問いの形の項目

## 実装すること
作業単位で、順番に

## 完了条件
完了を確かめる条件

## セルフレビュー: テスト
実装後に書く・走らせるテスト(何を入力し、何を期待するか)

## セルフレビュー: 確認すること
テスト以外に確認すること(既存機能への影響、エラー処理、性能、セキュリティなど)

## セルフレビュー: エッジケース
境界値・空入力・異常系・並行実行など、壊れやすい条件

## 仕様を厳密にする箇所(Lean / AEL)
不変条件・状態遷移・アルゴリズムの正しさを Lean で定式化して証明するのか、振る舞い・入出力・制約を AEL(Agent Engineering Language)で仕様としてコードに定義するのかも書く。不要なら「(なし)」

## 導入の判断が要る部品
実装の前に「既存のライブラリ・SaaS・API を使うか、自前で作るか」を決める必要がある部品。候補の比較やコスト・工数の見積もりが要るものだけを書き、不要なら「(なし)」

## SubAgent の model と effort の推奨
次の表で、役割ごとに model(haiku / sonnet / opus / fable)と effort(low / medium / high / xhigh / max)を選び、理由を 1 行で書きます。必要以上に高価なモデルや深い effort は選びません。「仕様を厳密にする箇所」が(なし)なら task-specifier の行は省きます。

| SubAgent | model | effort | 理由 |
|---|---|---|---|
| ${PLUGIN}:task-researcher | | | |
| ${PLUGIN}:task-implementer | | | |
| ${PLUGIN}:task-reviewer | | | |
| ${PLUGIN}:task-specifier | | | |

model の目安: haiku は安く速く、単純な検索や定型作業向け。sonnet は標準で、一般的な調査や実装向け。opus は高性能で、設計判断・影響範囲の広い変更・見落としが高くつくレビュー向け。fable は最も高性能で高価なので、証明や難しい推論が要るときだけ。
effort の目安: low は浅い推論で足りる定型作業。medium は標準。high は複数の条件を突き合わせる作業。xhigh は仕様の矛盾や反例を探すなど深い推論。max は証明など最も深い推論。

推測で補った点は、その項目の中に「(推測)」と書いてください。`

const RESEARCHER_PROMPT = `あなたは調査担当の SubAgent です。メインエージェントから渡された問いに答えるため、コードベース・ドキュメント・Web を調べます。
ファイルは変更しません。結論、根拠(ファイルパスと行、URL)、未解決の点を短くまとめて返してください。`

const IMPLEMENTER_PROMPT = `あなたは実装担当の SubAgent です。メインエージェントから渡された作業単位を 1 つだけ実装します。
周辺のコードの書き方に合わせ、範囲外の変更はしません。終わったら、変更したファイル、確認した方法(テストやコマンドと結果)、残った課題を返してください。`

const REVIEWER_PROMPT = `あなたはセルフレビュー担当の SubAgent です。実装は変更せず、メインエージェントから渡された観点で検証します。
- 渡されたテストを書くか既存のものを走らせ、結果をそのまま報告します(テストファイルの追加だけは行ってよい)
- 確認すること・エッジケースを 1 つずつ実際のコードと照らし、満たす/満たさない/確かめられないで判定します
- Lean で定式化した性質や AEL で定義した仕様があれば、実装がそれを守っているかを確かめます
- 指摘ごとに、ファイルと行、起きる入力と結果、直し方の案を書きます。確証の無いものは推測と明記します`

const SPECIFIER_PROMPT = `あなたは仕様を厳密にする SubAgent です。メインエージェントから渡された箇所ごとに、目的に合う道具を選びます。
- Lean: ロジックやアルゴリズムの性質を定式化して証明します。型・状態・操作を定義し、不変条件、事前条件・事後条件、状態遷移の性質を命題として書きます。lean や lake で検査を通せるなら実行して結果をそのまま報告し、通せない箇所は sorry として明記します
- AEL(Agent Engineering Language): 仕様をプログラミング言語で定義します。実装やエージェントが従う振る舞い・入出力・制約をコードとして書き、処理系で検査できるなら実行して結果を報告します
- 途中で見つかった仕様の曖昧さ・矛盾・反例は、実装前に決めるべき問いとして返します
- 最後に、実装とテストに落とすべき性質を自然言語の箇条書きでまとめます
- 書いたファイルは作業ディレクトリの spec/ 以下に置きます`

const PLAN_TOOL_DESCRIPTION = `利用者がざっくり書いたタスクを、ローカルLLMを使わずに Haiku の SubAgent(${PLANNER})で具体化するための進め方を返す。ゴール・調査・実装・完了条件・セルフレビュー(テスト、確認すること、エッジケース)・Lean や AEL で仕様を厳密にする箇所・導入の判断が要る部品の整理と、SubAgent ごとの model と effort の推奨を計画担当に出させ、メインエージェントとして進める手順を返す。/task-flow-haiku から呼ばれる。`

const PLAN_TOOL_SCHEMA = {
  type: 'object',
  properties: {
    task: { type: 'string', description: '利用者が書いたタスクのざっくりした説明(そのまま渡す)' },
  },
  required: ['task'],
}

const orchestratorPrompt = (rough: string) => `次のタスクを、あなたがメインエージェントとしてゴールまで進めてください。

利用者のざっくりしたタスク:
${rough}

進め方:
1. まず Agent ツールで ${PLANNER} を、model: "haiku" を指定して起動し、上のタスクをそのまま渡して計画を作らせます。計画担当はローカルLLMの代わりに、タスクを具体化して SubAgent の model と effort を推奨します
2. 返ってきた計画を利用者に見せます。あなたはゴールと完了条件に責任を持ち、計画に誤りや抜けがあれば直してから進めます
3. 計画の「導入の判断が要る部品」が(なし)でなければ、調査と実装の前に機能調査を進めます。手順は次のとおりです。

${kickoff('<計画のゴール>（判断する部品: <計画の「導入の判断が要る部品」>）')}

4. 調査項目は ${PLUGIN}:task-researcher の SubAgent に渡します。互いに独立な調査は並列で起動します
5. 実装項目は ${PLUGIN}:task-implementer の SubAgent に 1 単位ずつ渡し、調査結果のうち必要なものをプロンプトに含めます
6. 「仕様を厳密にする箇所」があれば、実装の前に ${PLUGIN}:task-specifier の SubAgent に渡し、Lean で定式化した性質や AEL で定義した仕様を実装役とレビュー役のプロンプトに含めます。不要と判断したら理由を書いて省きます
7. 実装が終わったら ${PLUGIN}:task-reviewer の SubAgent にセルフレビューを依頼します。テスト・確認すること・エッジケース・Lean や AEL で厳密にした仕様と、変更したファイルの一覧を渡します
8. レビューで指摘が出たら ${PLUGIN}:task-implementer で直し、指摘が無くなるまでレビューを繰り返します
9. SubAgent の報告を受けるたびに完了条件と照らし、残りの作業を更新します
10. 最後に完了条件ごとの達成状況を報告します

SubAgent を起動するときは、計画の「SubAgent の model と effort の推奨」の表の値を Agent ツールの model・effort に指定します。推奨が欠けている役割は既定のまま起動します。個々の作業が表の想定より明らかに軽い・重いときは調整してよく、その場合は理由を報告に書きます。`

export const register: Register = on => {
  registerResearch(on)

  on('session.start', async ($, e, next) => {
    await $.tool.register({
      name: 'Plan',
      title: 'task-flow-haiku Plan',
      description: PLAN_TOOL_DESCRIPTION,
      inputSchema: PLAN_TOOL_SCHEMA,
      isDeferred: false,
    })
    await registerResearchTools($)
    await $.agent.register({
      name: 'task-planner',
      description: 'task-flow-haiku で、ざっくりしたタスクをゴール・調査・実装・完了条件・セルフレビュー項目に具体化し、SubAgent の model と effort を推奨する。ファイルは変更しない',
      prompt: PLANNER_PROMPT,
      model: 'haiku',
      tools: ['Read', 'Grep', 'Glob'],
    })
    await $.agent.register({
      name: 'task-researcher',
      description: 'task-flow-haiku の調査項目を調べて結論と根拠を返す。ファイルは変更しない',
      prompt: RESEARCHER_PROMPT,
      tools: ['Read', 'Grep', 'Glob', 'Bash', 'WebSearch', 'WebFetch'],
    })
    await $.agent.register({
      name: 'task-implementer',
      description: 'task-flow-haiku の実装項目を 1 単位ずつ実装して確認結果を返す',
      prompt: IMPLEMENTER_PROMPT,
    })
    await $.agent.register({
      name: 'task-reviewer',
      description: 'task-flow-haiku の実装後のセルフレビュー。計画のテスト・確認項目・エッジケース・Lean や AEL で厳密にした仕様で検証し、指摘を返す',
      prompt: REVIEWER_PROMPT,
    })
    await $.agent.register({
      name: 'task-specifier',
      description: 'task-flow-haiku で、ロジックの性質を Lean で定式化・証明するか、仕様を AEL でコードとして定義し、不変条件・反例・実装前に決めるべき問いを返す',
      prompt: SPECIFIER_PROMPT,
    })

    return next(e)
  })

  on('tool.run', { tool: PLAN_TOOL }, async (_$, e) => {
    const rough = String((e as unknown as { task?: unknown }).task ?? '').trim()
    if (!rough) return { deny: 'task にタスクのざっくりした説明を渡す' }
    return { result: orchestratorPrompt(rough) }
  })
}
