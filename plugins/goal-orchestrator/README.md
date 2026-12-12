# goal-orchestrator

`/goal` で設定したゴールを、次の手順で達成するようモデルに指示する。

1. ゴールを、完了条件つきのタスクに分解する
2. TODO に登録し、依存関係から実行順序（並列可能なグループ）を付ける
3. 各タスクを SubAgent に委譲する。SubAgent は会話履歴を持たないため、ゴール全体・完了条件・対象ファイル・前タスクの成果・触ってはいけない範囲・報告形式をプロンプトに含める
4. グループごとに報告を検証し、最後にゴール全体の達成を確認する

1〜2ファイルの小さな変更や単発の調査のように、独立したタスクが1つにしかならないゴールでは、分解・委譲を省いて直接取り組む。

`/goal clear` などゴール文でない呼び出しでは何も添付しない。

## 導入

```
/plugin marketplace add UtakataKyosui/utakata-cc-mod
/plugin install goal-orchestrator@utakata-cc-mod
```

## 仕組み

`/goal <文面>` の実行時に `command.run` フックが新しい ID と目的を記録し、直後の `prompt.submit` フックで手順書をそのターンの `context` として一度だけ添付する。文面が同じでも新しい ID になる。

状態はプロジェクト内の `.claude/goals/` に保存する。直下に `.gitignore` を作成し、現在の ID と履歴は `current.json`、各 Goal は `<ID>.json` に記録する。`/goal clear` は選択を解除する。Mod が解釈する `/goal resume` は直近の Goal、`/goal resume <ID>` は指定した履歴を再開する。再開時も手順書を添付する。実行中の SubAgent は停止しない。

## 設定

userConfigによる設定項目はない。


## 使い方と制約

```text
/goal 認証処理を整理し、既存テストが通ることを確認する
```

委譲と検証は添付した手順書に従ってモデルが実行する。フック自身がタスクを作成・起動・監視するわけではない。`clear` / `status` / `off` / `stop` は手順書の添付対象外であり、実行中のSubAgentを停止する機能ではない。

[subagent-router](../subagent-router/README.md) は委譲先のモデルを選ぶ。[task-checkpoint](../task-checkpoint/README.md) の `/checkpoint history` で ID、`/checkpoint show` でタスクと条件、[execution-budget](../execution-budget/README.md) の `/budget status` で同じ ID の予算を確認できる。この3つの状態管理 Mod は単独でも動作する。

## 実装と検証

動作の入口は [hooks](hooks/)、設定は [manifest](.claude-plugin/plugin.json) を参照。開発用の検証手順は [ルートREADME](../../README.md#開発) に記載している。

[プラグイン一覧へ戻る](../../README.md)

