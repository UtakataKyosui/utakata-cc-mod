#!/usr/bin/env bash
# RustXNG の MCP サーバー (stdio) ランチャー。.mcp.json から呼ばれる。
# 使い方: rustxng-mcp.sh <runtime: cargo|docker> <profile> [config FILE の絶対パス (空なら渡さない)] [image tag (docker のみ、空なら latest)]
# 未インストールのときは、時間のかかる cargo install / docker pull を自動では走らせず、
# 手順を stderr に出して終了する (MCP の起動タイムアウトを避けるため)。stdout は MCP のプロトコル専用。
set -u

RUNTIME="${1:-cargo}"
PROFILE="${2:-standard}"
CONFIG="${3:-}"
TAG="${4:-latest}"

# ${user_config.…} が展開されずにそのまま届いた場合は既定値に戻す。
case "$PROFILE" in *\$\{*) PROFILE=standard ;; esac
case "$CONFIG" in *\$\{*) CONFIG="" ;; esac
case "$TAG" in ''|*\$\{*) TAG=latest ;; esac

case "$TAG" in *[!A-Za-z0-9_.-]*) echo "rustxng-mcp: image tag に使えない文字があります (使えるのは A-Za-z0-9_.- のみ): $TAG" >&2; exit 2 ;; esac
[ "${#TAG}" -le 128 ] || { echo "rustxng-mcp: image tag は 128 文字以内にしてください" >&2; exit 2; }
IMAGE="${RUSTXNG_IMAGE:-ghcr.io/rustxng/rustxng:$TAG}"

# config: 空なら --config を渡さない。指定時は絶対パスで実在するファイルだけ受け付ける。
if [ -n "$CONFIG" ]; then
  case "$CONFIG" in /*) ;; *) echo "rustxng-mcp: config は絶対パスで指定してください (受け取った値: $CONFIG)" >&2; exit 2 ;; esac
  [ -f "$CONFIG" ] || { echo "rustxng-mcp: config のファイルがありません: $CONFIG" >&2; exit 2; }
fi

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
    if [ -n "$CONFIG" ]; then
      exec rustxng mcp --profile "$PROFILE" --config "$CONFIG"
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
    # config はコンテナ内の /config/settings.toml に読み取り専用でマウントする。
    if [ -n "$CONFIG" ]; then
      exec docker run -i --rm -v "$CONFIG:/config/settings.toml:ro" "$IMAGE" mcp --profile "$PROFILE" --config /config/settings.toml
    fi
    exec docker run -i --rm "$IMAGE" mcp --profile "$PROFILE"
    ;;
  *)
    echo "rustxng-mcp: runtime は cargo か docker を指定してください (受け取った値: $RUNTIME)" >&2
    exit 2
    ;;
esac
