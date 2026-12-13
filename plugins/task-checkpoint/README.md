# task-checkpoint

ゴール、タスク、依存関係、成果物、検証結果、未解決事項をローカルに保存し、再開やCompaction後のプロンプトへ載せる。

## 使い方

```text
/checkpoint goal 認証処理を整理する
/checkpoint show
/checkpoint history
/checkpoint reconcile
/checkpoint diagnose
```

`/checkpoint reset` は台帳を初期化する。通常のタスク更新は `mcp__task-checkpoint__checkpoint` ツールで行う。

| op | 入力 | 用途 |
|---|---|---|
| goal | goal | ゴールの記録 |
| task | id, title, deps, status, note | タスク登録・更新 |
| conditions | conditions, reason | 選択中の Goal の検証条件を設定。変更時は理由が必要 |
| complete | なし | 必須条件と独立レビュー、作業の統合状態を照合し Goal を完了する |
| artifact | id, paths | ルートからの相対パスで成果物を登録 |
| verify | id, command, result | 単独台帳で実行済み検証のpass / failを記録 |
| issue | text | 未解決事項を追加 |
| resolve_issue | index | 未解決事項を解消 |
| show / reconcile | なし | 表示 / 保存状態と実ファイルの照合 |

タスクの状態はpending / running / blocked / failed / needs_recheck / done。runningへ移れるのは依存先がdoneのとき。doneにはpassの記録と、検証後に成果物が変わっていないことが必要。

入力例:

```json
{"op":"task","id":"auth","title":"認証処理の整理","deps":[],"status":"pending"}
```

## /goal から始めた場合

`/goal <文>` ごとに新規 ID を割り当て、目的・工程・条件・タスクと依存関係を `.claude/goals/<ID>.json` に記録する。併用中の execution-budget もこの ID を使う。`/goal clear` は履歴を保持したまま単独台帳に戻る。`/checkpoint history` で ID を調べ、`/goal resume <ID>` で再開する。ID 省略時は直近の履歴を使う。

タスク登録後、各タスクに必須条件を登録する。

```json
{"op":"conditions","conditions":[{"id":"unit","taskId":"auth","argv":["bun","test"],"required":true}]}
```

条件はまとめて置き換える。変更時には `reason` を記録し、完了済みタスクを再確認へ戻す。新しい条件での再検証と独立レビューが必要になる。AEL が必要な場合は `ael check` を自動追加する。

タスクを `running` にし、[verification-gate](../verification-gate/README.md) の `verify_run` または同じ判定を使う CLI で検証する。自己申告の `verify` は使えない。`task` で `done` にするときはタスクの証跡、`{"op":"complete"}` では全体の証跡を照合する。Claude Code の回答自体は停止できない。

世代が競合した場合は `/checkpoint show` で読み直す。書き込み失敗や破損では元ファイルを退避し、同じ ID の直前の保存内容 `.json.bak` を確認してから復元し、`/checkpoint reconcile` と再検証を行う。未知のスキーマ版は対応する Mod に更新する。複数プロセス間の排他ロックはないので、別セッションから同時に同じ Goal を編集しない。

`.claude/goals` の Goal 状態と証跡は Mod だけが書く。Write・Edit・NotebookEdit、書き込み系の MCP ツール、`.claude` と `goals` に触れる Bash は拒否する。状態は checkpoint、検証は `verify_run` で更新する。Bash の判定はコマンド文字列による推測で、完全ではない。

## 復元と保存

起動時と対象のCompaction後に照合する。保存されたrunningはneeds_recheckへ戻し、成果物の変更・欠落等を診断する。プロンプトには未完了タスクを優先して設定件数まで載せる。

Goal を選択していないときの単独台帳は既定で `.claude/checkpoints/` に保存する。`slot-a.json` と `slot-b.json` を交互に使い、チェックサム・世代・スキーマ版を確認する。破損した面は退避し、新しい未知のスキーマがあれば書き込まない。各保存先に .gitignore を作成する。

## 制約と連携

verifyはコマンドを実行せず、渡された結果を記録する。成果物の比較はサイズとmtimeによる近似で、内容ハッシュではない。保存する文字列は長さ制限と秘密らしい値のマスクを行うが、任意の秘密情報を完全に検出できるわけではない。

TODOはモデルがツールで明示的に更新する。reconcileはrunningを再確認へ戻す処理も行うため、実行中に呼ぶ場合は状態を確認する。

## 導入

```text
/plugin marketplace add UtakataKyosui/utakata-cc-mod
/plugin install task-checkpoint@utakata-cc-mod
```

## 設定

プラグイン設定の `userConfig` で次の項目を変更できる。既定値は [plugin.json](.claude-plugin/plugin.json) に定義されている。

| 項目 | 型 | 既定値 | 内容 |
|---|---|---|---|
| `saveDir` | string | `".claude/checkpoints"` | 相対パスはプロジェクトルートからの位置。中に .gitignore を自動で置き、git 管理から外す |
| `maxPromptTasks` | number | `20` | Compaction や再開のあと、システムプロンプトに載せるタスクの最大件数。未完了のものを優先する 範囲: 5〜100。 |


## 実装と検証

動作の入口は [hooks](hooks/)、設定は [manifest](.claude-plugin/plugin.json) を参照。開発用の検証手順は [ルートREADME](../../README.md#開発) に記載している。

[プラグイン一覧へ戻る](../../README.md)

