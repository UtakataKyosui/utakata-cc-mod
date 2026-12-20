#!/usr/bin/env bash
# RustXNG の MCP サーバー (stdio) ランチャー。.mcp.json から呼ばれる。
# 使い方: rustxng-mcp.sh <runtime: cargo|docker> <profile>
# 未インストールのときは、時間のかかる cargo install / docker pull を自動では走らせず、
# 手順を stderr に出して終了する (MCP の起動タイムアウトを避けるため)。stdout は MCP のプロトコル専用。
set -u

RUNTIME="${1:-cargo}"
PROFILE="${2:-standard}"
IMAGE="${RUSTXNG_IMAGE:-ghcr.io/rustxng/rustxng:latest}"

case "$RUNTIME" in
  cargo)
    if ! command -v rustxng >/dev/null 2>&1; then
      {
        echo "rustxng-mcp: rustxng コマンドが見つかりません (runtime=cargo)。"
        echo "  /rustxng-setup を実行するか、次を実行してください:"
        echo "    cargo install rustxng --locked"
        echo "  ~/.cargo/bin が PATH に入っているかも確認してください。"
      } >&2
      exit 127
    fi
    exec rustxng mcp --profile "$PROFILE"
    ;;
  docker)
    if ! command -v docker >/dev/null 2>&1; then
      echo "rustxng-mcp: docker コマンドが見つかりません (runtime=docker)。Docker をインストールするか、runtime を cargo に変更してください。" >&2
      exit 127
    fi
    if ! docker image inspect "$IMAGE" >/dev/null 2>&1; then
      {
        echo "rustxng-mcp: イメージ $IMAGE がありません、または Docker デーモンに接続できません。"
        echo "  /rustxng-setup を実行するか、次を実行してください:"
        echo "    docker pull $IMAGE"
      } >&2
      exit 1
    fi
    # -i: stdin を渡す (stdio の MCP に必須)。ポートは公開しない。
    exec docker run -i --rm "$IMAGE" mcp --profile "$PROFILE"
    ;;
  *)
    echo "rustxng-mcp: runtime は cargo か docker を指定してください (受け取った値: $RUNTIME)" >&2
    exit 2
    ;;
esac
