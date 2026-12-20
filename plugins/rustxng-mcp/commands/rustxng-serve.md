---
description: RustXNG の Web UI / HTTP API サーバーをバックグラウンドで起動・停止・状態確認する
argument-hint: "start|stop|status [cargo|docker] [--port N]"
---

RustXNG の Web UI / HTTP API サーバー (既定は http://127.0.0.1:29483) を操作します。これは MCP とは別物です。MCP はプラグインが stdio で自動起動します。

最初の引数が `start` / `stop` / `status` のどれかです。空なら `status` として扱ってください。方式とポートの既定はプラグイン設定の runtime (`${user_config.runtime}`) と port (`${user_config.port}`) です。これらが展開されずにそのまま見えている場合は、`cargo` と `29483` として扱ってください。引数に `cargo` / `docker` があれば `--runtime` に、`--port N` があればそのまま渡します。

次のコマンドを Bash で実行してください。

```
bash "${CLAUDE_PLUGIN_ROOT}/scripts/rustxng-ctl.sh" <start|stop|status> --runtime <cargo|docker> --port <port>
```

- `start` は、既に応答しているときは重複起動せず、未導入ならスクリプトが `/rustxng-setup` を案内して終了します。成功したら URL と `/readyz` の結果を報告してください。
- docker 方式でもホスト側は `127.0.0.1` にだけ公開されます。`--bind 0.0.0.0` はコンテナ内の話で、外部に公開する操作はしないでください。
- 失敗時はスクリプトが出すログの末尾をそのまま報告し、勝手に再試行しないでください。
- `stop` はこのプラグインが起動した PID またはコンテナだけを止めます。他のプロセスは止めません。

引数: $ARGUMENTS
