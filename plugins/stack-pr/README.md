# stack-pr

Issue の実装を頼まれたとき、変更範囲を見積もらせ、大規模なら `gh stack` の Stack PR に分割して進めさせる。通常規模なら単一 PR のまま進める。

Issue の URL、`Issue #12`、`#12 のイシュー`、`gh stack` などを含むプロンプトに、`prompt.submit` フックが手順書を `context` として添付する。`/` で始まるプロンプトへの手順書の添付は行わない。

## /goal から各層を検証する

goal-orchestrator と task-checkpoint を併用する場合は、通常のプロンプト判定に関係なく、登録したタスクと依存関係を使える。小規模な作業は単一ブランチで進める。独立した並列書き込みには [workspace-isolation](../workspace-isolation/README.md) を使う。

1. userConfig の `buildCommand` と `testCommand` にそれぞれ信頼するコマンドを JSON 配列の文字列で指定する。例は `["pnpm","build"]` と `["pnpm","test"]`。未設定では検証できない。引数は保存されるため秘密値を入れない。
2. 依存タスクを下層から順に `mcp__stack-pr__stack_plan` で登録する。初回の HEAD が基点になる。最下層を trunk に積み直したときは `base` に新しい起点 (ブランチ名かコミット) を渡して再計画する。再計画すると各層は未検証に戻る。層は一直線に積み、各層は計画順で直下の層の上に載せる。次はタスク ui が core に依存する場合の例。

```json
{"layers":[
  {"id":"core","branch":"feature/core","taskIds":["core"],"scope":["src/core"],"dependsOn":[]},
  {"id":"ui","branch":"feature/ui","taskIds":["ui"],"scope":["src/ui"],"dependsOn":["core"]}
]}
```

3. 利用許可のある操作だけで層を準備し、各ブランチの作業ツリーがクリーンな状態で `mcp__stack-pr__stack_verify` に層の `id` を渡す。下層の取り込みと範囲外変更を確認し、ビルド・テストと必須の場合の `ael check` を実行する。比較元に AEL の設定がある場合は、各層の `ael diff --fail-on-breaking` で制約の緩和や未解決の違反を検出する。
4. 再開時は `mcp__stack-pr__stack_status` で照合する。変更・欠落したブランチと、それに依存する上層は再検証する。Goal の完了判定でも各層の SHA と現在の HEAD への取り込みを照合する。

Goal ツールが呼ぶ gh コマンドは利用確認の `gh stack --help` のみ。使えない場合も計画を保存する。Goal 開始や計画の登録だけで commit・push・PR 作成・merge を許可しない。以下の通常の手順も明示的な許可の範囲内で行う。

## 「変更範囲が大きい」の基準

A を1つでも満たす、または B を2つ以上満たすと大規模。

| 区分 | 条件（既定値） |
|---|---|
| A | 見込み変更行数 400 以上 |
| A | 見込み変更ファイル数 15 以上 |
| A | 3 つ以上の層・領域（スキーマ、バックエンド、フロントエンド、インフラ、ドキュメントなど）にまたがる |
| A | 破壊的変更を含み、他の変更と同居する |
| B | 見込み変更行数 200 以上 |
| B | 見込み変更ファイル数 8 以上 |
| B | リファクタリングと機能追加が同居する |
| B | 独立して検証できる受け入れ条件が 3 つ以上 |
| B | 新規依存の追加を含む |

B の行数・ファイル数は A の半分。実装中に実際の差分が基準を超えたら、その時点で Stack PR に切り替える。

## 進め方（stackPlanningMode）

大規模と判定したあとの進め方を2つから選べる。

| stackPlanningMode | 流れ | 向く場面 |
|---|---|---|
| `plan`（既定） | 実装前に層（ブランチ・内容・完了条件・対象ファイル）を表で計画し、`gh stack init` → 実装 → `gh stack add -Am` で下から積む | 設計が見えている。層ごとにレビューを回したい |
| `after` | 1本の作業ブランチで通して実装し、層の最後のコミットごとに `git branch` で切って、各層のテストを確認してから `gh stack init <下> ... <上>` で取り込む | 実装しながら構造が見えてくる。先に動くものを作りたい |

- 設定の `stackPlanningMode` が既定値。プロンプトに `stack:plan` / `stack:after`（または「実装前にスタックを計画して」「実装後にスタックに分割して」）と書くと、その回だけ上書きできる。
- どちらも、各層は単独でビルド・テストが通る単位にする。`gh stack submit --auto` で PR を作り、タイトルを `[n/N]` 形式に直す。Issue は最上層の PR だけ `Closes`、ほかは `Refs`。
- `after` は `git rebase -i` を使えないので、層が切れないときは `git reset --soft` で戻して層ごとに積み直す。
- マージ、ドラフト解除、スタックの削除はユーザーが求めるまで行わない。

閾値（行数・ファイル数・層の数）も userConfig で変更できる。

## 導入

```
/plugin install stack-pr@utakata-cc-mod
```

[プラグイン一覧へ戻る](../../README.md)
