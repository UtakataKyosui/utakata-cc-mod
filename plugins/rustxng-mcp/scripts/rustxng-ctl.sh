#!/usr/bin/env bash
# RustXNG のセットアップとサーバー (Web UI / HTTP API) の起動・停止・状態確認。
#
# 使い方:
#   rustxng-ctl.sh setup  [--runtime cargo|docker] [--force]
#   rustxng-ctl.sh start  [--runtime cargo|docker] [--port N] [--profile NAME]
#   rustxng-ctl.sh stop   [--runtime cargo|docker] [--port N]
#   rustxng-ctl.sh status [--runtime cargo|docker] [--port N]
#
# 方式 (--runtime、省略時は環境変数 CLAUDE_PLUGIN_OPTION_RUNTIME、それも無ければ cargo):
#   cargo  cargo install rustxng --locked / rustxng --bind 127.0.0.1 --port 29483
#   docker docker pull / docker run -p 127.0.0.1:PORT:29483 ... --bind 0.0.0.0 --port 29483
#          (コンテナ内で 0.0.0.0 に bind するが、ホスト側の公開は 127.0.0.1 のみ)
# 環境変数: RUSTXNG_IMAGE (既定 ghcr.io/rustxng/rustxng:latest)、RUSTXNG_STATE_DIR (PID とログの置き場)
set -u

IMAGE="${RUSTXNG_IMAGE:-ghcr.io/rustxng/rustxng:latest}"
STATE_DIR="${RUSTXNG_STATE_DIR:-${CLAUDE_PLUGIN_DATA:-${XDG_STATE_HOME:-$HOME/.local/state}/rustxng-mcp}}"
CONTAINER_PORT=29483
HOST=127.0.0.1

die() { echo "rustxng-ctl: $1" >&2; exit "${2:-1}"; }
usage() { sed -n '2,15p' "$0" | sed 's/^# \{0,1\}//'; exit "${1:-0}"; }

[ $# -ge 1 ] || usage 2
CMD="$1"; shift
RUNTIME="${CLAUDE_PLUGIN_OPTION_RUNTIME:-cargo}"
PORT="${CLAUDE_PLUGIN_OPTION_PORT:-29483}"
PROFILE="${CLAUDE_PLUGIN_OPTION_PROFILE:-standard}"
FORCE=0

while [ $# -gt 0 ]; do
  case "$1" in
    --runtime) [ $# -ge 2 ] || die "--runtime には値が要ります" 2; RUNTIME="$2"; shift 2 ;;
    --port)    [ $# -ge 2 ] || die "--port には値が要ります" 2; PORT="$2"; shift 2 ;;
    --profile) [ $# -ge 2 ] || die "--profile には値が要ります" 2; PROFILE="$2"; shift 2 ;;
    --force)   FORCE=1; shift ;;
    -h|--help) usage 0 ;;
    *) die "不明な引数: $1" 2 ;;
  esac
done

# スラッシュコマンドの置換が効かず "${user_config.…}" がそのまま届いた場合は既定値に戻す。
case "$RUNTIME" in cargo|docker) ;; *\$\{*) RUNTIME="${CLAUDE_PLUGIN_OPTION_RUNTIME:-cargo}" ;; esac
case "$PORT" in *\$\{*) PORT=29483 ;; esac
case "$PROFILE" in *\$\{*) PROFILE=standard ;; esac

case "$RUNTIME" in cargo|docker) ;; *) die "runtime は cargo か docker を指定してください (受け取った値: $RUNTIME)" 2 ;; esac
case "$PORT" in ''|*[!0-9]*) die "port は数値で指定してください (受け取った値: $PORT)" 2 ;; esac
{ [ "$PORT" -ge 1 ] && [ "$PORT" -le 65535 ]; } || die "port は 1〜65535 で指定してください (受け取った値: $PORT)" 2
case "$PROFILE" in standard|clean|full) ;; *) die "profile は standard / clean / full のいずれかです (受け取った値: $PROFILE)" 2 ;; esac

PIDFILE="$STATE_DIR/rustxng-$PORT.pid"
LOGFILE="$STATE_DIR/rustxng-$PORT.log"
NAME="rustxng-mcp-$PORT"
URL="http://$HOST:$PORT"

have() { command -v "$1" >/dev/null 2>&1; }

http_code() { curl -s -m 3 -o /dev/null -w '%{http_code}' "$URL$1" 2>/dev/null || true; }

pid_alive() { # PID が生きていて rustxng のプロセスか
  local pid="$1" cmd
  [ -n "$pid" ] || return 1
  kill -0 "$pid" 2>/dev/null || return 1
  cmd="$(ps -p "$pid" -o command= 2>/dev/null || true)"
  case "$cmd" in *rustxng*) return 0 ;; *) return 1 ;; esac
}

docker_running() { [ "$(docker inspect -f '{{.State.Running}}' "$NAME" 2>/dev/null || true)" = "true" ]; }

cmd_setup() {
  if [ "$RUNTIME" = cargo ]; then
    if have rustxng && [ "$FORCE" -eq 0 ]; then
      echo "rustxng は導入済みです: $(command -v rustxng) ($(rustxng --version 2>&1 | head -n 1))"
      echo "更新するときは --force を付けて再実行してください。"
      return 0
    fi
    have cargo || die "cargo が見つかりません。Rust (1.89 以上と C ツールチェーン) を https://rustup.rs/ から導入してから再実行してください。自動では導入しません。" 127
    echo "+ cargo install rustxng --locked$([ "$FORCE" -eq 1 ] && echo ' --force')"
    echo "(ビルドに数分以上かかることがあります)"
    if [ "$FORCE" -eq 1 ]; then cargo install rustxng --locked --force; else cargo install rustxng --locked; fi || die "cargo install に失敗しました" 1
    if have rustxng; then
      echo "導入しました: $(command -v rustxng) ($(rustxng --version 2>&1 | head -n 1))"
    else
      die "インストールは終わりましたが rustxng が PATH にありません。~/.cargo/bin を PATH に追加してください。" 1
    fi
  else
    have docker || die "docker が見つかりません。Docker を導入してから再実行してください。自動では導入しません。" 127
    docker info >/dev/null 2>&1 || die "Docker デーモンに接続できません。Docker を起動してから再実行してください。" 1
    echo "+ docker pull $IMAGE"
    docker pull "$IMAGE" || die "docker pull に失敗しました (レジストリの認証設定が壊れている場合も失敗します。出力を確認してください)" 1
    echo "導入しました: $(docker run --rm "$IMAGE" --version 2>&1 | head -n 1)"
  fi
  echo "次: /rustxng-serve start で Web UI / HTTP API を起動できます。MCP は Claude Code の再読み込み後に使えます。"
}

wait_ready() {
  for _ in $(seq 1 30); do
    [ "$(http_code /healthz)" = "200" ] && return 0
    sleep 1
  done
  return 1
}

cmd_start() {
  mkdir -p "$STATE_DIR" || die "状態ディレクトリを作れません: $STATE_DIR"
  if [ "$(http_code /healthz)" = "200" ]; then
    echo "$URL は既に応答しています。重複起動はしません (停止は: stop --runtime $RUNTIME --port $PORT)。"
    return 0
  fi
  if [ "$RUNTIME" = cargo ]; then
    have rustxng || die "rustxng がありません。先に setup --runtime cargo を実行してください。" 127
    if [ -f "$PIDFILE" ] && pid_alive "$(cat "$PIDFILE" 2>/dev/null)"; then
      echo "PID $(cat "$PIDFILE") が起動中ですが $URL は未応答です。ログ: $LOGFILE"
    fi
    echo "+ rustxng --bind $HOST --port $PORT --profile $PROFILE"
    nohup rustxng --bind "$HOST" --port "$PORT" --profile "$PROFILE" >"$LOGFILE" 2>&1 </dev/null &
    echo $! >"$PIDFILE"
  else
    have docker || die "docker がありません。先に setup --runtime docker を実行してください。" 127
    docker image inspect "$IMAGE" >/dev/null 2>&1 || die "イメージ $IMAGE がありません。先に setup --runtime docker を実行してください。" 1
    if docker inspect "$NAME" >/dev/null 2>&1; then
      docker_running && die "コンテナ $NAME は起動中ですが $URL は未応答です。docker logs $NAME を確認してください。" 1
      docker rm "$NAME" >/dev/null 2>&1 || true
    fi
    echo "+ docker run -d --rm --name $NAME -p $HOST:$PORT:$CONTAINER_PORT $IMAGE --bind 0.0.0.0 --port $CONTAINER_PORT --profile $PROFILE"
    # ホスト側は 127.0.0.1 にだけ公開する。コンテナ内の 0.0.0.0 は docker のポート転送に必要。
    docker run -d --rm --name "$NAME" -p "$HOST:$PORT:$CONTAINER_PORT" "$IMAGE" \
      --bind 0.0.0.0 --port "$CONTAINER_PORT" --profile "$PROFILE" >/dev/null || die "docker run に失敗しました" 1
  fi
  if wait_ready; then
    echo "起動しました: $URL (healthz 200 / readyz $(http_code /readyz))"
    echo "/readyz が 200 でないとき、プロファイルに使える検索ソースがありません (clean はローカルインデックスが要ります)。"
  else
    echo "30 秒待っても $URL/healthz が応答しません。" >&2
    if [ "$RUNTIME" = cargo ]; then echo "ログ: $LOGFILE" >&2; tail -n 20 "$LOGFILE" >&2 2>/dev/null; else docker logs --tail 20 "$NAME" >&2 2>/dev/null; fi
    exit 1
  fi
}

cmd_stop() {
  if [ "$RUNTIME" = cargo ]; then
    local pid=""
    [ -f "$PIDFILE" ] && pid="$(cat "$PIDFILE" 2>/dev/null)"
    if pid_alive "$pid"; then
      kill "$pid" && echo "停止しました (PID $pid)"
    else
      echo "このプラグインが起動した rustxng (port $PORT) は見つかりません。"
    fi
    rm -f "$PIDFILE"
  else
    have docker || die "docker がありません。" 127
    if docker inspect "$NAME" >/dev/null 2>&1; then
      docker stop "$NAME" >/dev/null && echo "停止しました (コンテナ $NAME)"
      docker rm "$NAME" >/dev/null 2>&1 || true
    else
      echo "コンテナ $NAME はありません。"
    fi
  fi
}

cmd_status() {
  echo "runtime=$RUNTIME port=$PORT url=$URL"
  if [ "$RUNTIME" = cargo ]; then
    if have rustxng; then echo "インストール: 済 ($(command -v rustxng), $(rustxng --version 2>&1 | head -n 1))"; else echo "インストール: 未 (cargo: $(have cargo && echo あり || echo なし))"; fi
    local pid=""
    [ -f "$PIDFILE" ] && pid="$(cat "$PIDFILE" 2>/dev/null)"
    if pid_alive "$pid"; then echo "プロセス: 起動中 (PID $pid, ログ $LOGFILE)"; else echo "プロセス: このプラグインが起動したものは無し"; fi
  else
    if ! have docker; then echo "インストール: 未 (docker なし)"
    elif ! docker info >/dev/null 2>&1; then echo "docker: デーモンに接続できません"
    else
      if docker image inspect "$IMAGE" >/dev/null 2>&1; then echo "イメージ: 取得済 ($IMAGE)"; else echo "イメージ: 未取得 ($IMAGE)"; fi
      if docker_running; then echo "コンテナ: 起動中 ($NAME, $(docker port "$NAME" 2>/dev/null | tr '\n' ' '))"; else echo "コンテナ: $NAME は無し"; fi
    fi
  fi
  echo "healthz: $(http_code /healthz)  readyz: $(http_code /readyz)  (000 は未接続)"
}

case "$CMD" in
  setup) cmd_setup ;;
  start) cmd_start ;;
  stop) cmd_stop ;;
  status) cmd_status ;;
  -h|--help|help) usage 0 ;;
  *) die "不明なサブコマンド: $CMD (setup / start / stop / status)" 2 ;;
esac
