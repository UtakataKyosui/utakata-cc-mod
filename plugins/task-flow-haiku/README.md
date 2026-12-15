# task-flow-haiku

ざっくり書いたタスクを具体化し、メインエージェントと SubAgent で進める Mod。[work-mod](https://github.com/UtakataKyosui/work-mod) の task-flow から、ローカルLLM (Ollama の Gemma4 と `clef-flash:9b`) を外し、その役目を Haiku の SubAgent に置き換えたもの。Ollama の起動やモデルの取得は要らない。

| task-flow (work-mod) | task-flow-haiku |
|---|---|
| Gemma4 がタスクを具体化する | `task-planner` (model: haiku) が具体化する |
| `clef-flash:9b` が SubAgent の model と effort を確率つきで選ぶ | 同じ `task-planner` が表で推奨する (確率なし) |
| `Plan` ツールが Ollama に HTTP で問い合わせる | `Plan` ツールは通信せず、計画担当を起動する手順を返す |
| 機能調査は Plan が自動で始める | 計画に導入の判断が要る部品があれば、メインエージェントが `Begin` で始める |

## 使い方

1. `/task-flow-haiku <タスクのざっくりした説明>` を打つ
2. Claude がツール `mcp__task-flow-haiku__Plan` を呼び、返ってきた手順に従う
3. メインエージェントが `task-flow-haiku:task-planner` を `model: "haiku"` で起動する。計画担当は次の項目を返す (ファイルは変更しない)
   - ゴール、調査するべきこと、実装すること、完了条件
   - セルフレビューで走らせるテスト、確認すること、エッジケース
   - 仕様を厳密にする箇所 (Lean で定式化して証明するか、AEL で仕様をコードとして定義するか。不要なら「(なし)」)
   - 導入の判断が要る部品 (既存のライブラリ・SaaS・API を使うか自前で作るか。不要なら「(なし)」)
   - SubAgent ごとの model (haiku / sonnet / opus / fable) と effort (low〜max) の推奨と理由
4. メインエージェントは計画を利用者に見せ、誤りや抜けを直してから、計画に従って SubAgent を起動する。推奨の model と effort は Agent ツールに指定する。作業が想定より軽い・重いときは調整してよい

## 導入

```text
/plugin marketplace add UtakataKyosui/utakata-cc-mod
/plugin install task-flow-haiku@utakata-cc-mod
```

`CLAUDE_CODE_ENABLE_FUNCTION_HOOKS=1` が要る。ネットワーク通信は行わない。

work-mod の `task-flow` とはツール名・SubAgent 名・コマンド名が別なので、同時に入れても衝突しない。

## SubAgent

| SubAgent | 役割 |
|---|---|
| `task-flow-haiku:task-planner` | model は haiku 固定。タスクを具体化し、SubAgent の model と effort を推奨する。Read・Grep・Glob だけを使い、ファイルは変更しない |
| `task-flow-haiku:task-researcher` | 調査項目を調べ、結論と根拠を返す。ファイルは変更しない |
| `task-flow-haiku:task-implementer` | 実装項目を 1 単位ずつ実装し、確認した方法と結果を返す |
| `task-flow-haiku:task-specifier` | ロジックの性質は Lean で定式化して証明し、振る舞いや制約は AEL (Agent Engineering Language) で仕様としてコードに定義する。ファイルは `spec/` に置く |
| `task-flow-haiku:prior-art-scout` | 機能調査で、同種の機能を持つ製品・OSS・設計事例を集める |
| `task-flow-haiku:package-scout` | 機能調査で、使えそうなライブラリ・SaaS・API を探してライセンス・料金・適合性を評価する |
| `task-flow-haiku:task-reviewer` | 実装後に、計画のテスト・確認すること・エッジケース・厳密にした仕様で検証し、指摘を返す |

メインエージェントは、仕様を厳密にする箇所があれば実装の前に specifier を呼ぶ。実装が終わったら reviewer にセルフレビューを頼み、指摘が無くなるまで implementer で直す。

## 機能調査

実装の前に、ライブラリ・SaaS・API を使うか自前で作るかを決めるための調査を、観点ごとに記録しながら進める。計画に導入の判断が要る部品があると、メインエージェントが `mcp__task-flow-haiku__Begin` で記録を始め、「機能調査」パネルを開く。

| 観点 | 内容 |
|---|---|
| requirements | 要件の整理 |
| prior-art | 既存事例 |
| packages | 既存パッケージ |
| fit | 要件との適合性 |
| cost | コスト |
| build-scope | 自前で作る範囲 |
| effort | 工数 |
| risks | リスクと確認事項 |

`mcp__task-flow-haiku__Record` で観点ごとに着手・完了・該当なしを記録し、`mcp__task-flow-haiku__Status` で記録を全部読み直せる。全観点を記録したら推奨案を利用者に示し、specifier と implementer のプロンプトに含めて計画に戻る。

## 制約

- model と effort の推奨は Haiku の判断で、work-mod の task-flow のような確率は付かない。迷う役割は、メインエージェントが理由を書いて調整する
- 計画を作るのも Haiku なので、work-mod の task-flow が使う 26B のローカルモデルより粗くなることがある。メインエージェントが計画を点検してから進める
