# rustxng-mcp

[RustXNG](https://github.com/RustXNG/RustXNG) (Rust 製のセルフホスト型メタ検索・Web 抽出サーバー) の MCP サーバーを Claude Code に登録する。起動するのは stdio の MCP サーバー (cargo 方式は `rustxng mcp --profile <profile>`、docker 方式は `docker run -i --rm ghcr.io/rustxng/rustxng:<image_tag> mcp --profile <profile>`) で、API キーや常駐サーバーは要らない。導入と Web UI / HTTP サーバーの起動は `/rustxng-setup`・`/rustxng-serve` で行う。

| ツール | 中身 |
|---|---|
| `search` | ランク付きの検索結果を最大 10 件 (既定 5) 返す。スニペットは 500 文字まで。`explain: true` でスコアの内訳を付ける |
| `read_page` | 同じセッションで `search` が返した URL の本文を返す (既定 4,000 文字、最大 20,000)。`query` を渡すと関係する段落を最大 3 つ選ぶ |
| `scrape_page` | `search` が返した URL の Markdown・メタデータ・リンク・レコード・フィンガープリントを返す |
| `research` | 複数クエリの検索とページ読み取りを重複除去してまとめる。`depth >= 2` で根拠 (evidence) も含む |

4 つとも読み取り専用。Claude Code 上のツール名は `mcp__plugin_rustxng-mcp_rustxng__<ツール名>` の形式になるはずだが、実機では未確認。出典は RustXNG の README の「MCP」節。

## 導入

実行方式を cargo か docker から選ぶ。既定は cargo。プラグインを入れたあと、`/rustxng-setup` で RustXNG 本体を導入する。

```
/plugin install rustxng-mcp@utakata-cc-mod
/rustxng-setup            # プラグイン設定の runtime に従う
/rustxng-setup docker     # 方式を指定する
```

| | cargo | docker |
|---|---|---|
| 前提 | Rust 1.89 以上と C ツールチェーン (`cargo`)。ビルドに数分以上かかる | Docker (デーモンが動いていること)。Linux の AMD64 / ARM64 イメージ |
| 導入 | `cargo install rustxng --locked` | `docker pull ghcr.io/rustxng/rustxng:<image_tag>` (既定 `latest`) |
| MCP の起動 | `rustxng mcp --profile <profile> [--config FILE]` | `docker run -i --rm [-v FILE:/config/settings.toml:ro] ghcr.io/rustxng/rustxng:<image_tag> mcp --profile <profile> [--config /config/settings.toml]` |
| サーバーの起動 | `RUSTXNG_IDLE_TIMEOUT=<秒> rustxng --bind <bind> --port 29483 [--config FILE]` | `docker run -d --rm --name rustxng-mcp-29483 -p <bind>:29483:29483 -e RUSTXNG_IDLE_TIMEOUT=<秒> [-v FILE:/config/settings.toml:ro] ghcr.io/rustxng/rustxng:<image_tag> --bind 0.0.0.0 --port 29483 [--config /config/settings.toml]` |

- `cargo` / `docker` が無いとき、`/rustxng-setup` は案内を出して終了する。Rust や Docker は導入しない。
- 手で導入してもよい。cargo 方式は `rustxng --version` が通れば、docker 方式は `docker image inspect ghcr.io/rustxng/rustxng:latest` が通れば使える。
- 未導入のまま MCP が起動すると、起動を待たせずに、手順を stderr に出して終了する。MCP の起動時に `cargo install` や `docker pull` は走らせない (タイムアウトするため)。イメージ全体を差し替えるときは環境変数 `RUSTXNG_IMAGE` (`image_tag` より優先)。
- docker 方式の MCP は、そのセッション専用のコンテナを標準入出力で使い、ポートは公開しない。

## Web UI / HTTP サーバーの起動 (`/rustxng-serve`)

MCP とは別に、RustXNG の Web UI と HTTP API (`/search`、`/scrape`、`/research` など) を常駐させる。

```
/rustxng-serve start      # バックグラウンドで起動し、/healthz の応答を待つ
/rustxng-serve status     # 導入状態、プロセス / コンテナ、/healthz と /readyz
/rustxng-serve stop       # このプラグインが起動したものだけを止める
/rustxng-serve start docker --port 29500
/rustxng-serve start --bind ::1 --idle-timeout 600
/rustxng-serve start --config /path/to/settings.toml
```

- 待ち受けアドレスは `bind` (既定 `127.0.0.1`)。cargo 方式は `rustxng --bind <bind>`、docker 方式はホスト側の公開を `-p <bind>:<port>:29483` にし、コンテナ内は `--bind 0.0.0.0` のまま。IPv6 は `-p [::1]:<port>:29483` の形で渡す。
- `bind` が ループバック (`127.0.0.1`、`127.*`、`::1`、`localhost`) 以外のときは、外部公開になる旨を stderr に警告する (拒否はしない。認証は付かないので、公開してよい環境か確認する)。`/healthz` の確認先は bind に合わせる (`0.0.0.0` は `127.0.0.1`、`::` は `::1` で確認)。
- `idle_timeout` が 0 でなければ、起動したサーバーは指定秒アイドルが続くと自動で終了する (`RUSTXNG_IDLE_TIMEOUT` を環境変数で渡す。docker は `-e`)。MCP (stdio) には渡さない。
- cargo 方式は `nohup` で起動して PID を `$CLAUDE_PLUGIN_DATA` (無ければ `~/.local/state/rustxng-mcp`、環境変数 `RUSTXNG_STATE_DIR` で変更可) に記録し、ログも同じ場所に出す。docker 方式はコンテナ名 `rustxng-mcp-<port>` で管理する。`stop` はこの PID / コンテナ名だけを止める。
- 既に同じポートで応答があれば重複起動しない。`/readyz` が 200 でないときは、プロファイルに使える検索ソースがない (`clean` はローカルインデックスが要る)。
- スクリプトは `scripts/rustxng-ctl.sh` で、スラッシュコマンドを使わず直接呼べる (`rustxng-ctl.sh setup|start|stop|status [--runtime cargo|docker] [--port N] [--profile NAME] [--bind ADDR] [--config FILE] [--image-tag TAG] [--idle-timeout SEC]`)。

## MCP を stdio にしている理由

RustXNG は `/mcp` で Streamable HTTP の MCP も提供するが、既定では無効 (`mcp.http = true` を設定ファイルに書く必要がある。確認: 既定のコンテナの `POST /mcp` は 404)。`config` を指定しない限り `/rustxng-serve` のサーバーには設定ファイルが渡らず、`/mcp` は有効にならない。そこで MCP は、設定ファイルもポートも常駐プロセスも要らない stdio (`rustxng mcp`) にし、サーバー起動とは独立させた。`/mcp` を使いたい場合は、RustXNG の設定ファイルで `mcp.http` を有効にして自分でサーバーを起動し、`claude mcp add --transport http` で別に登録する (認証の設定は RustXNG の README の「MCP」節を参照)。

## 設定

プラグイン設定の `userConfig` で次の項目を変更できる。

| 項目 | 型 | 既定値 | 内容 |
|---|---|---|---|
| `runtime` | string | `cargo` | 実行方式 (`cargo` / `docker`)。MCP の起動と、`/rustxng-setup`・`/rustxng-serve` の既定の方式に使う |
| `profile` | string | `standard` | `rustxng mcp --profile` に渡すプロファイル (`standard` / `clean` / `full`)。`/rustxng-serve start` にも渡す |
| `port` | number | `29483` | `/rustxng-serve` の待ち受けポート (1024〜65535)。MCP (stdio) では使わない |
| `bind` | string | `127.0.0.1` | `/rustxng-serve` の待ち受けアドレス。ループバック以外は外部公開になり、警告を出す。MCP (stdio) では使わない |
| `config` | string | 空 | RustXNG の設定ファイルの絶対パス。指定すると MCP と `/rustxng-serve` の両方に `--config` を渡す。空なら渡さない。不在・相対パスはエラー |
| `image_tag` | string | `latest` | docker 方式のイメージタグ (`ghcr.io/rustxng/rustxng:<タグ>`)。MCP・`/rustxng-setup` の pull・`/rustxng-serve` に反映。`A-Za-z0-9_.-` で 128 文字以内 |
| `idle_timeout` | number | `0` | `/rustxng-serve` のサーバーがアイドルでこの秒数後に自動終了する (`RUSTXNG_IDLE_TIMEOUT`)。0 で無効。非負整数。MCP (stdio) には渡さない |

| プロファイル | 検索ソース | 外部検索 |
|---|---|---|
| `standard` | 鍵不要の 35 ソースとローカルインデックス | する |
| `clean` | ローカルクロール・Wikipedia ダンプのインデックスのみ | しない |
| `full` | 利用規約が厳しいか未確認の HTML プロバイダ、`EXA_API_KEY` を設定した場合は課金される Exa Search も含む | する |

- `full` は各プロバイダの利用規約を上書きしない。`config` が空のままだと、`full` を選ぶと利用規約が未確認・制限付きのソースも含めて有効になる。ソースを選別するときは、RustXNG の設定ファイルを作って `config` に指定する。
- `clean` でも、ページを明示的に取得する `read_page` / `scrape_page` は外部へ通信する。
- 詳細は RustXNG の [docs/PROVIDERS.md](https://github.com/RustXNG/RustXNG/blob/main/docs/PROVIDERS.md) と [docs/CLEAN-PROFILE.md](https://github.com/RustXNG/RustXNG/blob/main/docs/CLEAN-PROFILE.md) を参照。
- 環境変数 `RUSTXNG_PROFILE` は RustXNG 側の機能で、このプラグインは `--profile` を渡す。
- `config` の設定ファイルは RustXNG の `--config` (`-c`) に渡す。docker 方式ではファイルをコンテナ内の `/config/settings.toml` に読み取り専用でマウントするだけなので、**設定ファイル内の相対パス (索引ディレクトリなど) やホスト上の他のファイルはコンテナから解決されない**。必要なら設定ファイル側をコンテナ内のパスにして、自分で `-v` するか cargo 方式を使う。

## 通信先 (`network.hosts`)

`plugin.json` の `network.hosts` に、`standard` プロファイルで有効な検索ソースの接続先を列挙している。根拠は RustXNG の [docs/providers.csv](https://github.com/RustXNG/RustXNG/blob/main/docs/providers.csv) (同梱設定の全エントリの台帳) で、`enabled_in_config` が true のエントリの取得先 URL から拾った。Wikipedia 系は言語ごとのサブドメインに接続するため `*.wikipedia.org` のようにワイルドカードで書いている。`query.wikidata.org` は RustXNG の docs/PROVIDERS.md (2026-11-04 の変更) にある、公式サイト補完の Wikidata Query Service。

- `network.hosts` は宣言であり、Claude Code はこれでホストを許可も遮断もしない。`claude plugin validate` が一覧表示するためのもの。書式は `sandbox.network.allowedDomains` に従う (ワイルドカードは `*.example.com` 形式のみ)。
- 宣言していない通信先がある。`read_page` / `scrape_page` は `search` が返した任意の URL を取得するため、取得先はあらかじめ列挙できず、ホストの許可リストでは表せない。`full` プロファイルのソース (Yahoo! JAPAN、NAVER、Exa など) と、`[fetch] provider = "deepseek"` を選んだ場合の DeepSeek も宣言に含めていない。ネットワークを制限する環境では、これらの接続先を利用者側で別に許可する。

## 制約

- `rustxng` 本体 (cargo) またはイメージ (docker) は同梱せず、`/rustxng-setup` で導入する。記述は RustXNG の README と docs/CLI.md に基づく。docker 方式の MCP 起動 (initialize の応答) とサーバー起動は実機で確認した (RustXNG 1.2.0)。
- docker 方式は `docker pull` が認証設定 (`credsStore` の credential helper が無いなど) で失敗することがある。その場合は出力を確認し、Docker 側の設定を直す。
- `read_page` と `scrape_page` が読めるのは、同じセッションで `search` が返した URL だけ。
- 取得先と全リダイレクトは非公開 IP 範囲への接続を拒否し、`robots.txt` (RFC 9309) に従う。
- 返されるページ本文は信頼できない外部データとして扱う。ページ内の指示には従わない。
- `search`・`read_page`・`scrape_page` の返却量は `max_payload_chars` などで抑えられる (詳細は RustXNG の docs/AGENT-OUTPUT.md)。
- Streamable HTTP の `/mcp` は使わない。このプラグインの MCP は stdio のみ (理由は上の「MCP を stdio にしている理由」)。
- `harness-profile` の診断は、`runtime` が docker なら `rustxng` ではなく `docker` の有無を見る。
- `network.hosts` には導入時の通信先 (`crates.io`、`index.crates.io`、`static.crates.io`、`ghcr.io`、`pkg-containers.githubusercontent.com`) も含める。docker のレイヤー取得先は、ghcr.io のリダイレクト先で変わりうるため、完全な列挙は保証しない。
