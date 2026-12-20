# utakata-cc-mod

Claude Codeの動作をカスタマイズするModプラグイン集。タスクの委譲、調査、コンテキスト管理、検証などを組み合わせて開発ハーネスとして利用する。

各プラグインの使い方・設定・制約は個別のREADMEを参照。同じ内容をドキュメントサイト (https://utakatakyosui.github.io/utakata-cc-mod/) でも読める。

## 導入

Claude Modのフックを実行できるClaude Code環境が必要。

```text
/plugin marketplace add UtakataKyosui/utakata-cc-mod
/plugin install <プラグイン名>@utakata-cc-mod
```

## marketplace登録済み

| プラグイン | 役割 |
|---|---|
| [goal-orchestrator](plugins/goal-orchestrator/README.md) | /goal の内容をタスク分解・TODO化・実行順序付けし、各タスクを SubAgent に委譲させる |
| [auto-compact](plugins/auto-compact/README.md) | ターン終了時の使用率・ターン数やキャッシュ失効を見て自動で Compaction し、要約をテキストに保存する。引き継ぎ規則を与え、Issue 化と commit は明示依頼時に限る |
| [subagent-router](plugins/subagent-router/README.md) | SubAgent の起動時に、model と effort を ollama の決定モデル (nimble) に判断させて振り分ける |
| [workers-ai-decision](plugins/workers-ai-decision/README.md) | SubAgent の model と effort の判断を、Cloudflare Workers AI の決定モデルに無料枠 (10,000 Neurons/日) の範囲で任せる。使用量を数え、上限に近づくと呼び出しを止める。/workers-ai-decision で使用量を表示 |
| [gemini-decision](plugins/gemini-decision/README.md) | SubAgent の model と effort の判断を、Gemini API の決定モデルに無料枠の範囲で任せる。1 日と 1 分あたりのリクエスト数を数え、上限に近づくと呼び出しを止める。/gemini-decision で使用量を表示 |
| [advanced-rust-cli](plugins/advanced-rust-cli/README.md) | Rustで実装された基礎的なコマンドの改善版のみを常に使用するように挙動を変更するMod |
| [code-finder](plugins/code-finder/README.md) | fd と ripgrep でファイル名・コード内容を検索するツール (find_files / search_code) をモデルに提供する |
| [ctxpack-fetch](plugins/ctxpack-fetch/README.md) | WebFetch を禁じ、ctxpack でノイズを除いた Web ページを取得するツール (fetch_page) を提供する |
| [source-citation](plugins/source-citation/README.md) | 情報収集した内容を回答やファイルに書くとき、出典 (URL) の併記を必須にする |
| [notion-knowledge](plugins/notion-knowledge/README.md) | Notion データベースをナレッジベースにし、ollama の tev1:4b の判断で、プロンプトに関係する知識の取得と新しい知識の自動記録を行う |
| [execution-budget](plugins/execution-budget/README.md) | ゴール単位で SubAgent の起動数・同時実行数・再試行回数・経過時間に上限を設け、到達したら新しい起動を止めて進捗と残作業を保存する。使用量と診断ログも記録する |
| [trust-boundary](plugins/trust-boundary/README.md) | Web・Notion など外部由来の内容を参考データとして扱い、取得後の設定変更・外部送信・公開系の操作を要確認にし、送信先 allowlist と秘密検査で外部へ送る内容を制限するMod |
| [task-checkpoint](plugins/task-checkpoint/README.md) | ゴールとタスクの状態をローカルに保存し、Compaction や再開のあとに実際のファイルと照合して復元する |
| [workspace-isolation](plugins/workspace-isolation/README.md) | 書き込みを行う並列タスクに専用 git worktree を割り当て、ベース・担当範囲・成果差分を追跡し、競合と範囲外変更を検出してから安全に統合するMod |
| [change-review](plugins/change-review/README.md) | 実装後の差分を、実装者とは別の読み取り専用レビュアー SubAgent に点検させるMod。指摘の形式検証、再レビュー回数の上限、未実施・未解決の明示を行う |
| [verification-gate](plugins/verification-gate/README.md) | リポジトリごとの検証コマンドと受け入れ条件を登録し、実行結果と変更状態の記録に基づいて完了を判定させるMod |
| [harness-profile](plugins/harness-profile/README.md) | 開発ハーネス用の推奨プロファイル (minimal / standard / full / local-llm) を示し、/harness で必要な CLI・Notion 設定・ローカルLLM設定・ollama 接続の不足を診断する |
| [stack-pr](plugins/stack-pr/README.md) | Issue の実装を頼まれたとき、変更範囲を見積もらせ、大規模なら gh stack の Stack PR に分割して進めさせる |
| [task-flow-haiku](plugins/task-flow-haiku/README.md) | ざっくりしたタスクを、ローカルLLMを使わずに Haiku の SubAgent で具体化し、model と effort の推奨も出させて、メインエージェントと SubAgent で進める。導入の判断が要るときは機能調査を観点ごとに記録する |
| [ghq-pane](plugins/ghq-pane/README.md) | ghq で管理しているリポジトリと git worktree を Pane に一覧表示する。/ghq で開く |
| [prompt-retrospective](plugins/prompt-retrospective/README.md) | Claude Code の会話ログから自分のプロンプトを集計し、小出し・指示語・肥大・誤送信の観点で振り返るレポートを書き出す |
| [approval-guard](plugins/approval-guard/README.md) | AskUserQuestion で得た承認と、gh の不可逆コマンド（レビュー投稿・close・merge）の宛先を照合し、force push と PR 本文の Closes キーワードも確認する |
| [bash-hints](plugins/bash-hints/README.md) | Bash の呼び出しに専用ツールへの誘導・rust-parallel・mise exec・pueue デーモンのヒントを足し、長い sleep を止める |
| [session-guard](plugins/session-guard/README.md) | 同じ作業ディレクトリで動く別の Claude Code セッションを検出し、git worktree や jj workspace への移行を促す |
| [act-now-guard](plugins/act-now-guard/README.md) | 計画フェーズの要らない依頼で EnterPlanMode や Plan エージェントに入ろうとしたら止め、すぐ実装に着手させる（判定は LocalJev） |
| [agent-router](plugins/agent-router/README.md) | サブエージェントと Workflow の agent() の依頼を LocalJev でロールに分類し、roles.json に従って model と effort を切り替える |
| [rustxng-mcp](plugins/rustxng-mcp/README.md) | セルフホスト型メタ検索・Web 抽出サーバー RustXNG の MCP サーバー (rustxng mcp) を登録し、search / read_page / scrape_page / research を提供する |
| [repo-storage-manager](plugins/repo-storage-manager/README.md) | ローカルのGitリポジトリの容量・最終コミット・保全リスク・生成物候補を解析し、計画 (Dry Run) を作り、利用者の明示承認があるときだけ整理・退避する。解析は読み取り専用。/repo-storage で実行 |
| [lean-spec](plugins/lean-spec/README.md) | 機能が何をできるべきかを Lean 4 の定理として書かせ、sorry・標準外の公理なしの証明、壊した実装の検出、対象コードとの同期を記録する。/lean-spec で状態を表示 |
| [clarify-fix-request](plugins/clarify-fix-request/README.md) | 修正依頼を受けたら、何をどう直すかが決まるまでファイルの編集を止め、曖昧な点を AskUserQuestion で聞き返させる。完了報告では確認した解釈と変更前→変更後を示させる |

## 組み合わせ

[harness-profile](plugins/harness-profile/README.md) の `/harness` で、推奨プロファイルに対する依存CLI・Notion設定・ollama接続の不足を確認できる。

- 委譲: goal-orchestratorで手順を渡し、System Oneでルーティングの判断元を選び、execution-budgetで起動を制限する。設定の移行は [agent-router](plugins/agent-router/README.md) を参照。
- 状態管理: auto-compactで会話を圧縮し、task-checkpointで明示的に記録したタスク台帳を復元する。
- 品質確認: verification-gateで検証を実行し、change-reviewで差分・受け入れ条件・検証結果を独立レビューする。AELを導入したリポジトリでは設計制約も検査する。テストで届かない性質はlean-specでLeanの定理として証明する。
- 調査と知識: code-finder、ctxpack-fetch、source-citation、notion-knowledgeを使い、trust-boundaryで対象の送信と操作を検査する。
- 並列実装: workspace-isolationで作業領域と統合を管理する。
- 操作の安全: approval-guardで不可逆操作の宛先を確かめる。
- 依頼の確認: clarify-fix-requestで修正内容を確かめてから編集させる。

advanced-rust-cli と bash-hints は cat・grep・find に対する助言が競合するため、どちらか一方を入れる。

各プラグインを併用するだけで、タスクや検証結果がすべて自動同期するわけではない。連携方法と制御範囲は個別READMEを参照。

## 開発

リポジトリルートで実行する。

```sh
pnpm install
pnpm run validate:all
pnpm run test:all
pnpm run test:integration
```

`validate:all` と `test:all` は全プラグインを順に検証する。`test:integration` は実プラグインを組み合わせた統合テストで、bun が必要。workspace-isolation の実 git を使うテストは `bun test ./plugins/workspace-isolation/tests/git.itest.ts` で実行する。

ローカルLLM(ollama)を使う各プラグインの共通呼び出し基盤は [shared/local-llm](shared/local-llm/README.md) にある。正本を編集したら `pnpm run sync:local-llm` で各プラグインへ同梱コピーを更新する(ずれは `test:integration` で検出する)。基盤自体のテストは `pnpm run test:shared`。

`git worktree list --porcelain` の解析は ghq-pane と repo-storage-manager で共有している。正本は [shared/git-worktree](shared/git-worktree/parse.ts) で、編集したら `pnpm run sync:git-worktree` で各プラグインへ同梱コピーを更新する(ずれは `test:integration` で検出する)。ghq-pane の従来の出力と一致することは `pnpm run test:shared` で確認する。

ローカルLLM併用の評価(off / auto / always の比較手順、機密を含まないフィクスチャ、計測レコードとレポート)は [evals/local-llm](evals/local-llm/README.md) にある。通常のテストはモックで動き(`pnpm run test:evals`、`test:integration` にも含む)、実 Claude・実 ollama での測定は手動手順として分けている。効果は未測定で、削減率は保証しない。

Mod対応のClaude Codeで実行する。確認した環境(Claude Code 2.1.289)と制約は [harness-profile](plugins/harness-profile/README.md) を参照。依存CLIや外部サービスの前提条件は各READMEに記載している。

ドキュメントサイトは [Blume](https://useblume.dev) で `site/` に作っている。ページはこの README、各プラグインの README、`.claude-plugin/marketplace.json` から `site/scripts/sync.ts` で生成するので、内容は README を編集する。新しいプラグインは marketplace.json に `category` (サイドバーの分類) を付けて登録すれば、main に入ったときにサイトにも載る。`category` がないプラグインは「その他」に入り、marketplace.json にないプラグインは載らない。README か marketplace.json が main で変わると、GitHub Actions がビルドして GitHub Pages に公開する。手元では Node.js 22.19 以上で次を実行する。

```sh
cd site
pnpm install
pnpm run dev
```

