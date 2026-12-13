# workers-ai-decision

System One の選択は環境変数 `UTAKATA_ROUTER=workers`。外部送信にはさらに `UTAKATA_EGRESS=workers` が必要。秘密らしい入力は送信しない。[既存環境の移行手順](../../shared/system-one/README.md)

SubAgent の起動時に、タスクに合う model と effort を Cloudflare Workers AI の決定モデルに判断させて振り分ける。Workers AI の無料枠 (10,000 Neurons/日) の範囲に収まるよう、使用量を自分で数えて上限に近づいたら呼び出しを止める。

| 項目 | 内容 |
|---|---|
| 判断の材料 | agent type、description、prompt の先頭 3000 文字 |
| 判断の結果 | model: `haiku` / `sonnet` / `opus`、effort: `low` / `medium` / `high` / `xhigh` / `max` |
| 既定の決定モデル | `@cf/meta/llama-3.1-8b-instruct-fp8-fast` → `@cf/meta/llama-4-scout-17b-16e-instruct` の順 |
| 通信先 | `https://api.cloudflare.com/client/v4/accounts/<accountId>/ai/run/<model>` |

ローカルに LLM を置けない環境で、振り分けを Cloudflare に任せる。複数のルーターを導入している環境では `UTAKATA_ROUTER` で選択した系統が動作する。

## 無料枠の扱い

- Workers AI の無料枠は 1 日 10,000 Neurons (UTC 0 時に切り替わる)。1 回の判断は、既定のモデルでおよそ 5〜10 Neurons なので、1 日に千回以上は無料枠に収まる。
- 呼び出す前に、入力の文字数からコストを多め (1 トークン = 2 文字、出力は上限の 48 トークン) に見積もる。その日の使用量に足して `dailyNeuronBudget` (既定 8,000) を超える場合は [System One の固定ルール](../../shared/system-one/README.md) で起動する。
- 通信中の呼び出しの見積りは、使用量の書き込みが終わるまで予約として残す。応答を受け取れなかった呼び出し (タイムアウトなど) は、処理された可能性があるので見積り分を数える。
- 成功した応答に `usage` (トークン数) があれば、価格表 ([policy.ts](hooks/policy.ts) の `PRICES`) で実測に近い値へ直して加算する。価格表にないモデルは 70B 級の価格で数える。
- `429` かつエラーコード `3036` (無料枠の使い切り) を受けたら、その日は呼ばない。
- 使用量は `$.store` に保存され、セッションをまたいで数える。同じアカウントの別の用途 (他の Worker や別のマシン) の使用量は数えられないので、上限は 10,000 に対して余裕を持たせてある。
- Workers Paid プランのアカウントでは、無料枠を超えると 1,000 Neurons あたり $0.011 が課金される。この Mod は `dailyNeuronBudget` を超えて呼ばないので、上限を 10,000 以下にしている限り課金は発生しない見込みだが、見積りは保証ではない。

使用量は `/workers-ai-decision` で確認できる。

## 動作

- 失敗 (接続失敗・タイムアウト・廃止されたモデル・不正な応答・混雑) したモデルは、次の 5 回の SubAgent 起動のあいだ試さず、次のモデルへ回す。全モデルが失敗した場合は固定ルールで起動する。
- 認証に失敗 (401/403) したら、そのセッションでは以後呼ばない。トーストで知らせる。
- 応答は JSON モード (`response_format: json_schema`) で受け、スキーマ外の値は失敗として扱う。JSON 文字列でもオブジェクトでも読める。
- Agent 呼び出しが model を明示している場合と fork は対象外。
- model は `agent.spawn` フックで、effort は SubAgent 自身のリクエストの `turn.step` フックで適用する。
- Cloudflare のモデルカタログは廃止が頻繁にある。廃止されたモデルは `410` で失敗して自動で飛ばされるが、全部が廃止されると何も振り分けなくなる。そのときは `models` を [カタログ](https://developers.cloudflare.com/workers-ai/models/) の現行のモデルに差し替える。

## 導入

1. Cloudflare のダッシュボードでアカウント ID を確認し、Workers AI の権限を持つ API トークンを作る (「Workers AI」テンプレート)。
2. Mod を入れ、設定に `accountId` と `apiToken` を入れる。空のあいだは何もしない。

```
/plugin install workers-ai-decision@utakata-cc-mod
```

## 設定

プラグイン設定の `userConfig` で変更する。既定値は [plugin.json](.claude-plugin/plugin.json) に定義されている。

| 項目 | 型 | 既定値 | 内容 |
|---|---|---|---|
| `accountId` | string | `""` | Cloudflare のアカウント ID (英数字のみ)。空のあいだは何もしない |
| `apiToken` | string (機密) | `""` | Workers AI の権限を持つ API トークン。空のあいだは何もしない |
| `models` | string | 上表の 2 モデル | 先頭から試す決定モデルのカンマ区切り |
| `dailyNeuronBudget` | number | `8000` | 1 日 (UTC) に使う Neurons の上限。範囲: 100〜10000 |
| `timeoutSeconds` | number | `15` | 1 モデルあたりのタイムアウト。範囲: 3〜60 |
| `skipCalls` | number | `5` | 失敗したモデルを飛ばす SubAgent 起動数。範囲: 0〜50 |

## プライバシーと trust-boundary

- 判断のために、SubAgent のタスクの description と prompt の先頭 3000 文字を Cloudflare (`api.cloudflare.com`) へ送る。機密を含むタスクが多いリポジトリでは使わない。Workers AI の対象モデルは入力を保持しない (zero data retention) とされているが、モデルごとに確認する。
- API トークンは機密の `userConfig` として保存され、診断ログには書かない。ログに残るのはモデル名・Neurons・入力の文字数・失敗の理由コードだけで、プロンプトと応答の本文は記録しない。
- [trust-boundary](../trust-boundary/README.md) を入れている場合は、`allowedHosts` に `api.cloudflare.com` を足す。足さないと送信が拒否され、元の指定のまま起動する。`scanOutbound` が有効なら、プロンプトに秘密情報らしい内容があるときも送信が止まる。
- 決定モデルの応答は参考データで、スキーマを通った model と effort だけを使う。判断結果がタスクの品質や費用の削減を保証することはない。

## 動作確認と制約

`/workers-ai-decision` で設定の有無と使用量を確認し、SubAgent を起動すると、使った決定モデルと選んだ model / effort がトーストで通知される。切り替わらない場合は、アカウント ID とトークン、`models` の廃止状況、trust-boundary の許可、model の明示指定や fork の有無を確認する。

実際の Cloudflare への通信は、通常のテストでは行わずモックで検証している。実モデルでの精度と Neurons の実測は、利用者の環境で確認する。

## 実装と検証

動作の入口は [hooks](hooks/)、設定は [manifest](.claude-plugin/plugin.json) を参照。開発用の検証手順は [ルートREADME](../../README.md#開発) に記載している。

[プラグイン一覧へ戻る](../../README.md)
