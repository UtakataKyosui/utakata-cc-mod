# System One の設定と移行

Claude Code の環境変数 `UTAKATA_ROUTER` で、サブエージェントの起動時に判定するルーターを一つ選びます。複数のルーターをインストールしていても、登録順にかかわらず選んだ系統だけが有効です。

| 移行前に使っていた Mod | `UTAKATA_ROUTER` | `UTAKATA_EGRESS` | 引き継ぐ設定 |
|---|---|---|---|
| [agent-router](../../plugins/agent-router/README.md) | `localjev` | 未設定 | `endpoint`、`mode`、`confidenceThreshold`、`roles.json` |
| [subagent-router](../../plugins/subagent-router/README.md) | `ollama`（未設定時の既定） | 未設定 | `ollamaUrl`、`models`、タイムアウト等 |
| [workers-ai-decision](../../plugins/workers-ai-decision/README.md) | `workers` | `workers` | アカウント ID、トークン、モデル、Neurons 予算 |
| [gemini-decision](../../plugins/gemini-decision/README.md) | `gemini` | `gemini` | API キー、モデル、リクエスト予算 |
| 自動判定を無効にする | `off` | 未設定 | — |

1. 表に従って、Claude Code を起動する環境で変数を設定します。既存の `userConfig` と `roles.json` は引き続き利用できます。たとえば LocalJev を使い続ける場合は `export UTAKATA_ROUTER=localjev` を設定します。
2. LocalJev と Ollama の URL にはループバックを指定します。外部ルーターを使う場合は、送信内容を確認した上で対応する `UTAKATA_EGRESS` を設定します。外部送信の判定は切り詰め前の依頼文、説明、エージェント種別すべてを検査します。`trust-boundary` を導入している場合は、ルーターのホストもその許可リストで許可します。
3. Claude Code を起動し直し、`/harness doctor`（harness-profile 導入時）でルーターを確認します。自動振り分けの対象となる SubAgent を起動して、ステータスやデバッグログの `System One: source=…` を確認します。

LocalJev の `/v1/systemone` は役割選択、Ollama・Workers AI・Gemini は model と effort の提案を返します。各プロトコルの接続設定を使い、判定結果を共通の `Decision` に変換します。結果には判定元、役割、リスク、モデルの提案、推奨 effort、追加検証が含まれます。リスク分類と追加検証はローカルルールで決めます。Goal の必須検証・完了判定・権限承認は、それぞれの既存の判定経路で扱います。

接続できない場合、応答が不正な場合、予算上限に達した場合は選択した系統の固定ルールで続行します。既存の model 指定を使い、変更可能な effort を重大タスクで `high` にします。その他のタスクはホストの既定設定で進みます。モデル候補を複数指定した場合、選択した系統の予算とタイムアウトの範囲で次候補を試すことがあります。

```sh
bun test ./evals/system-one.test.ts
```

評価は 4 つのルーターの実フックを同時に登録し、模擬応答で重大タスクの見落とし、判定の経過時間、送信バイト数、二重呼び出し、使用量の計上（Workers AI の Neurons と Gemini のリクエスト数）を測ります。遅延と使用量は、外部サービスの本番実測や実際の請求額とは異なります。
