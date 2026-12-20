---
description: RustXNG の Web UI / HTTP API サーバーをバックグラウンドで起動・停止・状態確認する
argument-hint: "start|stop|status [cargo|docker] [--port N] [--profile NAME] [--bind ADDR] [--config FILE] [--image-tag TAG] [--idle-timeout SEC]"
---

RustXNG の Web UI / HTTP API サーバー (既定は http://127.0.0.1:29483。待ち受けアドレスはプラグイン設定の bind) を操作します。これは MCP とは別物です。MCP はプラグインが stdio で自動起動します。

最初の引数が `start` / `stop` / `status` のどれかです。空なら `status` として扱ってください。方式とポートの既定はプラグイン設定の runtime (`${user_config.runtime}`) と port (`${user_config.port}`) です。これらが展開されずにそのまま見えている場合は、`cargo` と `29483` として扱ってください。引数に `cargo` / `docker` があれば `--runtime` に、`--port N` があればそのまま渡します。

そのほかの設定も同様に、引数があればそれを、なければプラグイン設定の値を `start` / `status` に渡します。展開されずに `${user_config.…}` のまま見えている値や空の値は、渡さずに省略してください (スクリプトが既定値に戻します)。

- `--profile` (profile: `${user_config.profile}`、既定 `standard`。`start` で必ず渡す。`clean` を選んでいるのに省略すると外部の検索元が有効になってしまう)
- `--bind` (bind: `${user_config.bind}`、既定 `127.0.0.1`)
- `--config` (config: `${user_config.config}`、絶対パス。空なら省略)
- `--image-tag` (image_tag: `${user_config.image_tag}`、既定 `latest`。docker 方式のイメージタグ)
- `--idle-timeout` (idle_timeout: `${user_config.idle_timeout}`、秒。既定 `0` = 無効)

次のコマンドを Bash で実行してください。

```
bash "${CLAUDE_PLUGIN_ROOT}/scripts/rustxng-ctl.sh" <start|stop|status> --runtime <cargo|docker> --port <port> [--profile <name>] [--bind <addr>] [--config <file>] [--image-tag <tag>] [--idle-timeout <sec>]
```

- `start` は、既に応答しているときは重複起動せず、未導入ならスクリプトが `/rustxng-setup` を案内して終了します。成功したら URL と `/readyz` の結果を報告してください。
- bind が `127.0.0.1` / `::1` / `localhost` 以外のときは、スクリプトが外部公開になる旨の警告を stderr に出します。ユーザーが明示的に指定していない限り、ループバック以外には変えないでください。docker 方式のコンテナ内の `--bind 0.0.0.0` はポート転送のためで、ホスト側の公開先は bind だけです。
- `idle_timeout` が 0 でなければ、その秒数アイドルが続くとサーバーが自動で終了します (`RUSTXNG_IDLE_TIMEOUT`)。
- `config` は MCP とサーバーの両方に渡されます。docker 方式では読み取り専用でマウントするため、設定ファイル内の相対パスは解決されません。
- 失敗時はスクリプトが出すログの末尾をそのまま報告し、勝手に再試行しないでください。
- `stop` はこのプラグインが起動した PID またはコンテナだけを止めます。他のプロセスは止めません。

引数: $ARGUMENTS
