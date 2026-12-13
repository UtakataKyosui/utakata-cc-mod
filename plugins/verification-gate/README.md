# verification-gate

受け入れ条件ごとに検証コマンドを実行し、終了コードと作業ツリーの状態から完了判定の証跡を提供する。

## 前提

検証に使用するCLIと、変更状態を取得するためのGitが必要。Git管理外ではコマンドが成功しても、再変更の有無を判断できないため未検証扱いになる。

## Goal と連携する場合

1. `/goal` で開始し、[task-checkpoint](../task-checkpoint/README.md) にタスクを追加する。たとえばタスク ID が `t1` なら、checkpoint に次の入力で条件を登録する。

   ```json
   {"op":"conditions","conditions":[{"id":"unit","taskId":"t1","argv":["pnpm","test"],"required":true}]}
   ```

2. 必要なら変更前に `verify_run` に `{"baseline":true}` を渡す。変更後に `verify_run` を実行する。引数は `{}` で全件、`{"id":"unit"}` で単一条件になる。基準実行は完了の証跡に数えない。
3. `/verification` で確認し、checkpoint でタスクを `done` にする。全タスク完了後に `{"op":"complete"}` で Goal の完了を申請する。必須条件が空、未成功、失効の場合や、必要なレビュー・層・worktree が未検証の場合は完了できない。

証跡は `.claude/goals/<Goal ID>.verification.json` に保存する。各条件の直近の基準実行と検証について Goal・タスク・条件の ID、条件の版、argv、開始・終了時刻、終了コード、判定、コードと仕様の Git ハッシュを記録する。出力本文は保存せず、Goal 検証では失敗ログの LLM 抽出も行わない。秘密値を argv に含めない。保存のたびに証跡を読み直し、その実行が扱う条件の記録だけを置き換えるので、条件を個別に並行実行しても別の条件の失敗を古い成功で上書きしない。同じプロセス内の保存は直列にする。別プロセスとの間に排他ロックは無い。

`.claude/goals` は Write・Edit・NotebookEdit、書き込み系の MCP ツール、Bash から直接扱えない。証跡や Goal 状態を直接書いて完了判定を通すことを防ぐためで、Bash の判定はコマンド文字列による推測なので、変数展開や別言語経由の書き込みまでは見抜けない。

コマンドの前後と完了時に HEAD、変更ファイル、Git が無視していない未追跡ファイルを照合する。仕様には `.ael/`、`.claude/lean-spec.json`、Lean ファイルなどを含める。Git 取得不能、一覧の切り詰め、内容照合が必要なファイルが 500 件を超える場合は完了を保留する。条件の変更後は再検証が必要になる。

Claude Code Mod の `turn.complete` は主回答の後に通知する API で、回答を取り消せない。保留理由は通知と `/verification` に表示し、checkpoint の保存時に完了遷移を拒否する。

### CLI・CI

対象リポジトリのルートで次を実行する。別リポジトリではスクリプトを絶対パスで指定する。

```sh
bun run scripts/goal-gate.ts baseline unit
bun run scripts/goal-gate.ts run
bun run scripts/goal-gate.ts check
```

`check` は照合のみを行う。`run` と `baseline` は省略可能な条件 ID を受け付け、登録した argv を直接実行してから同じ照合を行う。終了コードは完了可能なら 0、保留なら 1、Goal 未登録などのエラーなら 2。CLI は Goal を完了に変更しない。CI では信頼できる Goal 設定を用意し、そのチェックアウトで改めて検証する。ローカルの証跡ファイルは署名されていないため、外部から渡された実行記録やコマンドを信用しない。

## 単独で使う場合

1. `mcp__verification-gate__verify_define` で条件を登録する。
2. 必要なら変更前に `verify_run` を `{"baseline":true}` で実行する。
3. 変更後に `verify_run` を `{}` で実行する。
4. `verify_status` または `/verification` で現在の状態を確認する。

登録例（ツールへの入力）:

```json
{"conditions":[{"id":"tests","description":"既存テストが通る","command":["pnpm","test"],"timeout_sec":300}]}
```

条件は最大20件、idは英数字・_・-で40文字以内。commandはシェルを介さないargv配列。再登録は条件全体を置き換え、実行記録を消す。`verify_run` にidを渡すとその条件だけを実行する。省略時は全件を順番に実行する。

## 判定と保存

成功、失敗、未実行、タイムアウト、検証不可、成功後の再変更を区別する。変更前の成功後に失敗すれば回帰、変更前と同じ終了コードの失敗なら既存の失敗として表示する。既存の失敗も成功には数えない。

条件と実行時刻・終了コード・所要時間・変更状態をプラグインstoreにプロジェクトルート単位で保存する。出力本文は保存せず、失敗時だけ末尾をモデルへ返す。

## 失敗ログのローカルLLM抽出

失敗した検証コマンドの出力は、既定ではこれまでどおり末尾 `outputTailChars` 文字を返す。エラーが末尾より前にある場合に備え、`llmMode` でローカルLLM(ollama)による抽出を有効にできる。共通基盤は [shared/local-llm](../../shared/local-llm/README.md)。

- 出力(標準出力+標準エラー)を最大100000文字まで収集する。超えるときは先頭と末尾の半分ずつを残し、中央は収集しない。
- 収集したログを1行ずつ(1行300文字まで)に分けて行IDを付け、LLMには関係する行のID(エラー・失敗したテスト・前後の関連行、60件まで)だけを選ばせる。LLMは本文を書かない。
- 返すのは選ばれた行の原文で、`L<行番号>: 本文` の形に組み立てる。行番号は収集したログ内の番号。離れた行の間は `…`、収集しなかった中央をまたぐ箇所は省略文を挿入する。返却は `outputTailChars` 文字までで、超えた分は後ろの行から省き、行数を見出しに示す。見出しには、LLMが選んだ抜粋であること、収集上限による切り詰めがあれば明記する。
- LLMへ送る入力は `maxInputChars` に収める。ログが長いときは先頭側と末尾側の行だけを渡し、省略した行数をプロンプトに含める。
- LLMは表示する行の選択にだけ使う。終了コード・タイムアウト・変更状態・成功判定・既存失敗や再変更の判定は従来の決定的な処理のままで、記録の確定後に行い、結果は一切影響しない。成功・タイムアウト・実行不可の条件ではLLMを呼ばない。
- 入力と応答は参考データ。ログ本文は保存せず、診断記録(デバッグログ)にも理由コード・モデル名・所要時間・文字数だけを書き、本文は残さない。

| llmMode | 動作 |
|---|---|
| `off`(既定) | 通信せず、従来どおり末尾を返す |
| `auto` | 収集したログが `outputTailChars` を超えるとき(末尾だけでは収まらないとき)だけ試す |
| `always` | 失敗した条件ごとに必ず試す |

選択の失敗(接続不能・タイムアウト・不正な応答・範囲外や重複のID・空の選択・入力上限超過・trust-boundaryによる拒否)は、どのモードでも例外にならず、従来の `--- <id> の出力 (末尾) ---` に戻る。ollamaの宛先は trust-boundary の `allowedHosts` に含める必要がある(既定の `http://localhost:11434` は許可される)。

### 追加確認の手順

出力は保存しないので、抜粋の外側が必要なときは次のいずれかで確認する。

1. `verify_run` に失敗した条件の `id` を渡して再実行し、出力の末尾を取得する。
2. 抜粋の行番号を手掛かりに、同じコマンド(`verify_status` や `/verification` が示す `$ ...`)を、Bashなどでファイルへ保存して実行し、該当行の前後を読む(収集上限を超えた長いログでは、行番号は先頭側と末尾側それぞれの収集範囲内のもの)。
3. 抜粋が不十分と感じたら、抜粋だけで原因を断定せず、上記で原文を確認してから修正に入る。

## 制約と連携

完了報告そのものは止められず、モデルへの案内と通知で判定を守らせる。既存失敗の分類は終了コードの比較による近似。未追跡ファイルの内容ハッシュは最大500件で、Gitが無視するファイルは変更判定に含まれない。

[change-review](../change-review/README.md) へ検証結果を渡せる。[task-checkpoint](../task-checkpoint/README.md) のverifyは結果の記録であり、このツールの実行結果が自動転記されるわけではない。

## 導入

```text
/plugin marketplace add UtakataKyosui/utakata-cc-mod
/plugin install verification-gate@utakata-cc-mod
```

## 設定

プラグイン設定の `userConfig` で次の項目を変更できる。既定値は [plugin.json](.claude-plugin/plugin.json) に定義されている。

| 項目 | 型 | 既定値 | 内容 |
|---|---|---|---|
| `defaultTimeoutSec` | number | `300` | 条件ごとにタイムアウトを指定しなかったときに使う。超えたコマンドは強制終了し、タイムアウトとして記録する 範囲: 5〜600。 |
| `outputTailChars` | number | `2000` | 失敗した検証コマンドの出力の末尾をこの文字数だけモデルへ返す。出力は保存しない 範囲: 0〜20000。LLM抽出の返却上限にも使う |
| `llmMode` | string | `off` | ローカルLLMによる失敗ログ抽出の利用モード。`off` / `auto` / `always` |
| `ollamaUrl` | string | `http://localhost:11434` | ollamaサーバーのベースURL |
| `models` | string | `tev1:4b,nimble` | 優先順のカンマ区切り。失敗したモデルは次へ回す |
| `timeoutSeconds` | number | `30` | 1モデルあたりのタイムアウト。範囲: 5〜120 |
| `totalTimeoutSeconds` | number | `60` | 全モデル合計の待ち時間の上限。範囲: 5〜600 |
| `maxAttempts` | number | `2` | 1回で試すモデルの最大数。範囲: 1〜10 |
| `keepAlive` | string | `1m` | ollamaのkeep_alive |
| `maxInputChars` | number | `12000` | LLMへ送る入力の上限。範囲: 500〜200000 |
| `maxOutputChars` | number | `4000` | LLMの応答の上限。超えた応答は不正として捨てる。範囲: 200〜100000 |


## 実装と検証

動作の入口は [hooks](hooks/)、設定は [manifest](.claude-plugin/plugin.json) を参照。開発用の検証手順は [ルートREADME](../../README.md#開発) に記載している。

[プラグイン一覧へ戻る](../../README.md)


## AEL と機能別検証

`.ael/kcl.mod` がある場合、または環境変数 `UTAKATA_AEL=required` で、Goal の条件登録時に `ael check` を必須にする。Goal の開始時点や Stack の比較元に設定があれば、作業中に削除しても必須検査は残る。Stack と CI は従来の仕様を含む比較元に対して `ael diff --fail-on-breaking` も実行する。仕様を変える場合は差分と理由を独立レビューへ渡す。CI は AEL 0.2.0 の公式バイナリをハッシュ検証して導入し、構造差分を実行結果のサマリーに出す。

CLI は AEL 0.2.0 以上を `PATH` に配置する。Claude Code で検査を重複させないため、verification-gate と AEL のネイティブ Claude Code フックは同時に有効にしない。Read 時に `ael contract --json <file>` を取得し、未提示の制約があれば初回の Edit / Write / MultiEdit を保留する。未導入のプロジェクトや制約のないファイルは通常どおり編集できる。必須の CLI を起動できない場合や設定が不完全な場合には、原因を通知して編集を保留する。シェル経由の編集は事前フックの対象外で、最終判定では差分全体を照合する。機能ごとの検証手順は [project-verify](skills/project-verify/SKILL.md) を参照。
