# gemini-decision

System One の選択は環境変数 `UTAKATA_ROUTER=gemini`。外部送信にはさらに `UTAKATA_EGRESS=gemini` が必要。秘密らしい入力は送信しない。

SubAgent の起動時に、タスクに合う model と effort を Google の Gemini API の決定モデルに判断させて振り分ける。Gemini API の無料枠に収まるよう、1 日と 1 分あたりのリクエスト数を自分で数えて、上限に近づいたら呼び出しを止める。

| 項目 | 内容 |
|---|---|
| 判断の材料 | agent type、description、prompt の先頭 3000 文字 |
| 判断の結果 | model: `haiku` / `sonnet` / `opus`、effort: `low` / `medium` / `high` / `xhigh` / `max` |
| 既定の決定モデル | `gemini-3.5-flash-lite` → `gemini-3.1-flash-lite` の順 |
| 通信先 | `https://generativelanguage.googleapis.com/v1beta/models/<model>:generateContent` |

[workers-ai-decision](../workers-ai-decision/README.md) と同じ判断を、Cloudflare のかわりに Gemini API に任せる版。[subagent-router](../subagent-router/README.md) の ollama 版とも同じ役割なので、複数入れた場合は一番外側が先に model を決め、内側は「model が指定済み」として何もしない。

「Google Decisions API」という名前の API は見つからなかったため、Google の決定モデルには Gemini API (Google AI Studio の無料枠) を使っている。

## 無料枠の扱い

- Gemini API の無料枠は、トークンの料金ではなく、モデルごと・プロジェクトごとのリクエスト数 (1 分あたり RPM、1 日あたり RPD) とトークン数 (TPM) の上限で決まる。上限の値はモデルと時期で変わるので、[AI Studio の Rate limit ページ](https://ai.google.dev/gemini-api/docs/rate-limits) で確認する。
- この Mod は `dailyRequestBudget` (既定 100) と `requestsPerMinute` (既定 5) を超える呼び出しをしない。既定は保守的な値で、確認した上限に合わせて調整する。
- 1 日の区切りは太平洋時間の 0 時 (RPD がリセットされる時刻)。使用量は `$.store` に保存され、セッションをまたいで数える。1 分の上限は、このセッションが送った分だけを数える。
- 同時に起動した SubAgent の分は、通信中のリクエスト数を 1 日の上限に足して判定する。使用量の書き込みが終わるまで、その予約は手放さない。
- 応答を受け取れなかったリクエスト (タイムアウトなど) は、Google 側で処理された可能性があるので、1 リクエストとして数える。
- 429 を受けたときは、エラーの `quotaId` に `PerDay` を含むなら 1 日の上限として、その日は呼ばない。それ以外 (1 分の上限など) は混雑として、そのモデルを一定回数飛ばして次のモデルへ回す。
- 1 回の判断は入力が数百〜数千トークン、出力が数十トークンの小さなリクエスト。無料枠では 1 日の RPD が実質の制約になる。
- **課金を有効にしていない Google Cloud プロジェクトの API キーを使うこと。** 課金を有効にした (有料枠の) プロジェクトでは、上限を超えても止まらず従量課金になる。この Mod の上限は呼び出し側の見積りで、保証ではない。

使用量は `/gemini-decision` で確認できる。

## 動作

- 失敗 (接続失敗・タイムアウト・廃止されたモデル (404)・不正な応答・混雑) したモデルは、次の 5 回の SubAgent 起動のあいだ試さず、次のモデルへ回す。全モデルが失敗したら振り分けず、元の指定のまま起動する。
- 認証に失敗 (401/403・無効なキー) したら、そのセッションでは以後呼ばない。トーストで知らせる。
- 応答は構造化出力 (`responseMimeType: application/json` と `responseSchema`) で受け、スキーマ外の値・途中で切れた応答・安全性でブロックされた応答は失敗として扱う。思考の要約は読まない。
- Agent 呼び出しが model を明示している場合と fork は対象外。
- model は `agent.spawn` フックで、effort は SubAgent 自身のリクエストの `turn.step` フックで適用する。
- Gemini のモデルは入れ替わりが速い。`models` は [モデルの一覧](https://ai.google.dev/gemini-api/docs/models) と無料枠の有無を確認して差し替える。

## 導入

1. [Google AI Studio](https://aistudio.google.com/apikey) で、課金を有効にしていないプロジェクトの API キーを作る。
2. Mod を入れ、設定に `apiKey` を入れる。空のあいだは何もしない。

```
/plugin install gemini-decision@utakata-cc-mod
```

## 設定

プラグイン設定の `userConfig` で変更する。既定値は [plugin.json](.claude-plugin/plugin.json) に定義されている。

| 項目 | 型 | 既定値 | 内容 |
|---|---|---|---|
| `apiKey` | string (機密) | `""` | Gemini API キー。空のあいだは何もしない |
| `models` | string | 上表の 2 モデル | 先頭から試す決定モデルのカンマ区切り (英数字・`.`・`-`・`_` のみ) |
| `dailyRequestBudget` | number | `100` | 1 日 (太平洋時間) に送るリクエスト数の上限。範囲: 1〜10000 |
| `requestsPerMinute` | number | `5` | 1 分に送るリクエスト数の上限。範囲: 1〜60 |
| `timeoutSeconds` | number | `15` | 1 モデルあたりのタイムアウト。範囲: 3〜60 |
| `skipCalls` | number | `5` | 失敗したモデルを飛ばす SubAgent 起動数。範囲: 0〜50 |

## プライバシーと trust-boundary

- **無料枠で送った入力は、Google の製品改善に使われる** (Gemini API の料金表で、無料枠の「Used to improve our products」が Yes)。SubAgent のタスクの description と prompt の先頭 3000 文字を送るので、機密や顧客のコードを含みうるリポジトリでは使わない。有料枠なら使われないが、課金が有効になる。
- API キーは機密の `userConfig` として保存され、`x-goog-api-key` ヘッダーで送る (URL には入れない)。診断ログには書かない。ログに残るのはモデル名・リクエスト数・入力の文字数・失敗の理由コードだけで、プロンプトと応答の本文は記録しない。
- [trust-boundary](../trust-boundary/README.md) を入れている場合は、`allowedHosts` に `generativelanguage.googleapis.com` を足す。足さないと送信が拒否され、元の指定のまま起動する。`scanOutbound` が有効なら、プロンプトに秘密情報らしい内容があるときも送信が止まる。
- 決定モデルの応答は参考データで、スキーマを通った model と effort だけを使う。判断結果がタスクの品質や費用の削減を保証することはない。

## 動作確認と制約

`/gemini-decision` で設定の有無と使用量を確認し、SubAgent を起動すると、使った決定モデルと選んだ model / effort がトーストで通知される。切り替わらない場合は、API キー、`models` の廃止状況、trust-boundary の許可、model の明示指定や fork の有無、1 分・1 日の上限への到達を確認する。

Google への通信は、通常のテストでは行わずモックで検証している。実モデルでの精度と無料枠の実際の上限は、利用者の環境で確認する。

## 実装と検証

動作の入口は [hooks](hooks/)、設定は [manifest](.claude-plugin/plugin.json) を参照。開発用の検証手順は [ルートREADME](../../README.md#開発) に記載している。

[プラグイン一覧へ戻る](../../README.md)
