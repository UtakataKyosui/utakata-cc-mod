---
description: RustXNG をマシンに導入する (cargo install、または docker pull)
argument-hint: "[cargo|docker] [--image-tag TAG] [--force]"
---

RustXNG を導入します。方式は引数で指定された `cargo` か `docker` で、指定がなければプラグイン設定の runtime (`${user_config.runtime}`) を使います。この値が展開されずに `${user_config.runtime}` のまま見えている場合は、`cargo` として扱ってください。

次のコマンドを Bash で実行してください。引数に `cargo` または `docker` があれば `--runtime` に渡し、`--force` があればそのまま渡します。docker 方式では、`--image-tag TAG` があればそれを、なければプラグイン設定の image_tag (`${user_config.image_tag}`) を `--image-tag` に渡します。展開されずに `${user_config.image_tag}` のまま見えている値や空の値は渡さず省略してください (`latest` になります)。

```
bash "${CLAUDE_PLUGIN_ROOT}/scripts/rustxng-ctl.sh" setup --runtime <cargo|docker> [--image-tag <tag>] [--force]
```

- cargo 方式は `cargo install rustxng --locked` を実行します。ビルドに数分から十数分かかることがあるので、Bash のタイムアウトを 600000 ms に指定してください。それでも終わらない場合はバックグラウンドで実行し、出力を確認してください。
- docker 方式は `docker pull ghcr.io/rustxng/rustxng:<タグ>` を実行します (タグの既定は `latest`)。
- `cargo` や `docker` が無いときはスクリプトが案内を出して終了します。Rust や Docker を勝手に導入しないでください。
- 終わったら、結果 (導入先とバージョン) を短く報告し、MCP サーバーを使うには Claude Code でプラグインを再読み込みするよう伝えてください。

引数: $ARGUMENTS
