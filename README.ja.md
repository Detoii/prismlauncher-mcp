# prismlauncher-mcp

[English](README.md) | 日本語

AIエージェントが [Prism Launcher](https://prismlauncher.org/) や
[Freesm Launcher](https://freesmlauncher.org/) などの互換フォークを、**Linux / macOS / Windows**
上で**ファイルレベルから**操作するための MCP（Model Context Protocol）サーバです。
インスタンスの作成、Modrinth / CurseForge からの mod 導入、ゲームの起動・停止、ログの読み取り、
スクリーンショットの取得までを、ランチャー本体を改変せずに行えます。mod の翻訳支援ツール
（言語ファイルの抽出、整合性チェック、言語パックのビルド）も備えていますが、これらは明示的に
呼ばれたときだけ動作します。

ここに含まれる機能はすべて、無改変の Prism Launcher または Freesm Launcher でそのまま動作します。
同じデータフォルダに対してオプションの `prism-bridge` 対応ビルドが起動している場合は、対応する
ライブ操作が自動的にブリッジ経由へ切り替わります。

## クロスプラットフォーム・Freesm Launcher 対応

このフォークでは、オリジナルの Windows + Prism Launcher 向け実装を拡張し、**全 56 ツール**が
**Linux / macOS / Windows** 上の無改変の **Prism Launcher / Freesm Launcher** で動作するように
しています（専用ビルドは不要です）。

- **ランチャーと設定ファイルの自動検出:** `FreesmLauncher` / `PrismLauncher` のデータフォルダ
  （Linux の XDG および Flatpak、macOS の `Application Support`、Windows の `%APPDATA%`）を
  自動で検出し、`freesmlauncher.cfg` / `prismlauncher.cfg` の存在する方を読み書きします
  （CurseForge の `FlameKeyOverride` も同様）。
- **実行ファイルの自動解決:** `PATH` 上の `freesmlauncher` / `prismlauncher` に加え、Linux の
  `.AppImage`（`~/AppImages`、`~/Applications`、`~/.local/bin`）、macOS の `.app` バンドル
  （`/Applications`、`~/Applications`）、Windows の標準インストール先（`%LOCALAPPDATA%\Programs`、
  `%ProgramFiles%`）を自動探索します。環境変数 `PRISM_EXE` での明示指定も可能です。
- **OS ネイティブなプロセス監視・停止:** Linux では `/proc`、macOS では `ps`（`ucomm` およびスペースを
  含むパスに対応）、Windows ではパス境界を意識した照合を使い、`get_instance_status`、`stop_instance`、
  `set_setting` の再起動要否判定を正確に行います。
- **ブリッジ不要の Java 検出・起動診断:** `list_javas` と `diagnose_instance` はブリッジなしでも
  ローカルの JVM（`/usr/lib/jvm`、`<dataDir>/java`、`JAVA_HOME`、`sdkman`/`mise`/`asdf`、macOS の
  JVM、Windows の各 JDK ※`javaw.exe` は隣接する `java.exe` でバージョンを取得）を走査し、全体設定と
  インスタンス個別設定のオーバーライド関係を反映して診断します。
- **ブリッジ不要の `.mrpack` エクスポート:** `export_instance`（`format: "mrpack"`）がファイルレベルでも
  動作します。Modrinth 由来の mod は `.pw.toml` から解決して `modrinth.index.json`（`sha1`/`sha512` 付き）
  にまとめ、残りの設定ファイルや非 Modrinth mod を `overrides/` に格納します。
- **GUI・旧形式との互換性:** `minecraft/` と `.minecraft/` の両方に対応しているほか、セクションヘッダのない
  旧 MultiMC 形式の `instance.cfg` や、Prism / Freesm の GUI が書き出すシングルクォート形式の
  `.index/*.pw.toml` も正しく扱えます。
- **Modpack 運用と安全性の強化:** パストラバーサル / Zip Slip 対策、`--read-only` の徹底、同一ミリ秒内の
  連続変更でも上書きされないバックアップ、`.mrpack` の並列ダウンロード、CurseForge マニフェストの固定バージョン
  そのままの導入（依存の二重導入を防止）、ログローテーション後の `wait_for_event` 追従、mod 更新時の
  `.disabled` 状態維持・ダウングレード防止を実装しています。

## 仕組み

Prism Launcher / Freesm Launcher は、エージェントが必要とする情報のほぼすべてをプレーンなファイルで保持しています:

| 対象 | ファイル |
| --- | --- |
| 全体設定 | `freesmlauncher.cfg` または `prismlauncher.cfg`（INI） |
| インスタンス定義 | `instances/<id>/instance.cfg`（INI）+ `mmc-pack.json` |
| コンポーネントのバージョン | [meta.prismlauncher.org](https://meta.prismlauncher.org/v1/) API |
| Mod | `instances/<id>/{minecraft,.minecraft}/mods/*.jar` + `.index/<slug>.pw.toml`（packwiz 形式） |
| ログ | `instances/<id>/{minecraft,.minecraft}/logs/latest.log` |
| スクリーンショット | `instances/<id>/{minecraft,.minecraft}/screenshots/*.png` |

起動はランチャー本体（`prismlauncher` / `freesmlauncher --launch <id>`）に委ねるため、
アカウント管理・Java 解決・ダウンロードは引き続きランチャー側が担当します。インスタンス内の
ゲームフォルダは `minecraft/` と `.minecraft/` の両方に対応しています。

## 翻訳支援（明示的な呼び出し専用）

mod の言語ファイル翻訳を支援する 3 つのツールです。他のツールから自動で起動されることはなく、
クライアントが直接呼び出したときだけ動作します。

1. `extract_lang` — mod の jar から `assets/<modid>/lang/*` を取り出し、
   `prismlauncher-mcp/lang-work/<slug>/source/` に展開します。
2. `lang-work/<slug>/translated/` に翻訳ファイルを用意し（相対パスは source と同じ、ファイル名は
   対象ロケールのもの）、`check_lang_consistency` で原文ロケールとの差分を確認します（キーの欠落・
   余剰、プレースホルダやフォーマットコードの不一致、未翻訳のまま残った値を報告）。
3. `build_lang_pack` — `translated/` をリソースパックとして zip 化し、インスタンスの
   `resourcepacks/` に配置します（既存パックを上書きする場合は `confirm: true` が必要で、事前に
   バックアップされます）。

## 安全性のモデル

- **破壊的ツールは `confirm: true` が必須**（`delete_instance`、`stop_instance`、`remove_mod`、
  `dedupe_mod`、`remove_server`、および `build_lang_pack` による既存パックの上書き）
- 上書き・削除されるファイルは、まずデータフォルダ内の
  `prismlauncher-mcp/backups/<timestamp>/` にコピーされます（同一ミリ秒内に連続して変更が入った場合も
  連番サフィックスで別フォルダに退避します）
- **すべての変更操作は監査ログに記録されます**（データフォルダ内の
  `prismlauncher-mcp/agent-ops.jsonl`）
- `--read-only`（または `PRISM_MCP_READ_ONLY=1`）を指定すると、すべての変更ツールとディスクへの
  副作用（起動時の状態フォルダ移行や `crossrefs.json` の書き出しを含む）が無効になります
- パストラバーサルおよび Zip Slip 対策により、ファイル操作は起動時に指定された単一のデータフォルダ内から
  外に出ません

## クイックスタート

```sh
npm install
npm run build
# Linux / macOS（例: Freesm Launcher）
node dist/index.js --data-dir ~/.local/share/FreesmLauncher
# Windows（例: Prism Launcher）
node dist/index.js --data-dir C:\path\to\PrismLauncher-data
```

データフォルダの解決順:

1. `--data-dir` 引数、または環境変数 `PRISM_DATA_DIR`
2. 実行ファイル隣の `UserData/`（ポータブル版、初期化済みの場合）
3. 各 OS の既定パス（Linux: `~/.local/share/{PrismLauncher,FreesmLauncher}` および Flatpak、
   macOS: `~/Library/Application Support/{PrismLauncher,FreesmLauncher}`、
   Windows: `%APPDATA%\{PrismLauncher,FreesmLauncher}`）

ランチャー本体（`prismlauncher`、`freesmlauncher`、`.AppImage`、`.app` 内のバイナリ、
`prismlauncher.exe` など）が標準の配置先にも `PATH` にもない場合は、環境変数 `PRISM_EXE` で
指定してください。

## ツール一覧

**インスタンス:** `list_instances`, `get_instance`, `create_instance`,
`clone_instance`, `delete_instance`, `set_instance_setting`,
`get_instance_setting`, `list_instance_settings`（主要キーの実効値を一括取得）,
`list_groups`, `list_versions`, `export_instance`（`.mrpack` / プレーン zip、ブリッジ有無を問わず利用可能）,
`diagnose_instance`（起動可否診断: 実効 Java と Minecraft 要求バージョンの照合、メモリ、具体的な問題点）,
`list_javas`（ブリッジ不要でローカル JVM・ランチャー管理 Java を検出）

**設定:** `get_settings`, `set_setting`（全体設定 `freesmlauncher.cfg` / `prismlauncher.cfg`）

**Mod（Modrinth）:** `search_mods`, `install_mod`（mod のほかリソースパック・シェーダー・データパックに
対応。必須依存は再帰的に導入され、任意依存は報告のみ）, `list_mods`, `remove_mod`, `set_mod_enabled`,
`check_mod_updates`, `update_mod`（`.disabled` 状態を維持し、より新しいプレリリースからのダウングレードを防止）,
`update_all_mods`（更新のある mod を Modrinth / CurseForge 両方まとめて更新。プレリリースのみの更新は
勝手に適用しません）, `list_mod_versions`（バージョン一覧。`install_mod` にバージョン ID を渡すと
固定・ロールバックが可能）。必須依存は重複排除つきで再帰導入され（同一ファイルが既にあれば再ダウンロードしない）、
親同士のバージョン競合や作者宣言の非互換 mod があれば報告・警告されます。

**クロスソース:** `cross_check_mods`（Modrinth と CurseForge の導入一覧をプロジェクトスラッグで突き合わせ、
両方から入っている真の重複、両ソースが認識する単一ファイル、もう片方でも公開されている mod、未特定 jar を
分類して報告。あわせて slug ⇔ 両プロジェクト ID の対応表を `<dataDir>/prismlauncher-mcp/crossrefs.json`
に記録します）, `dedupe_mod`（真の重複について、残す側を指定して他方を除去。除去前にバックアップ）

**CurseForge:** `search_mods_cf`, `list_mod_files_cf`（ファイル一覧。`install_mod_cf` にファイル ID を
渡すと固定・ロールバックが可能）, `install_mod_cf`（必須依存を再帰導入。作者が第三者配布を無効化した
ファイルは `blocked` として mod ページの URL とともに報告されます — スクレイピング等の回避は一切行いません）,
`list_blocked_mods`, `resolve_blocked_mods`（ユーザーが手動ダウンロードしたファイルを sha1 照合して配置）,
`check_mod_updates_cf`, `update_mod_cf`（`.disabled` 状態を維持し、より新しい beta/alpha からの
ダウングレードを防止）。API キーは `freesmlauncher.cfg` / `prismlauncher.cfg` の `FlameKeyOverride` に
設定されたユーザー自身のキーを使用します。

**Modpack:** `import_modpack`（`.mrpack`: 依存宣言からインスタンスを作成し、並列・sha1 検証つきで
ダウンロード、`overrides/` と `client-overrides/` を展開）, `install_modpack`（Modrinth のプロジェクト ID
指定。ブリッジ稼働時はランチャー本体の管理パックとして導入し、未稼働時は `.mrpack` をダウンロードして
ファイルレベルで取り込み）, `import_modpack_cf`（CurseForge 形式 zip: マニフェストからインスタンスを
作成し、固定された必須ファイルを blocked と同じ方針で導入、overrides を展開）

**ワールドと設定ファイル:** `list_worlds`, `get_world`（`level.dat`）, `copy_world`,
`backup_world`（サーバの `backups` へ zip 化）, `get_options`, `set_option`（`options.txt`）

**サーバ:** `list_servers`, `add_server`, `remove_server`（`servers.dat` を NBT レベルで編集し、
既存エントリの未知フィールドを保持します）

**ゲーム:** `launch_instance`, `get_instance_status`（クロスプラットフォーム Java PID 検出）,
`tail_log`, `wait_for_event`（ログのローテーション・切り詰め後も追従）, `stop_instance`,
`list_screenshots`, `get_screenshot`

**翻訳（明示呼び出し専用）:** `extract_lang`, `check_lang_consistency`, `build_lang_pack` — 上記「翻訳支援」セクションを参照してください。

## MCP クライアントとの接続

Claude Code、Codex、その他の MCP クライアント向け設定は [docs/setup.md](docs/setup.md) を参照してください。

AIエージェント向け: [docs/agent-guide.ja.md](docs/agent-guide.ja.md)（運用ルール、ワークフロー、全ツールリファレンス）

## ステータス

v0.9.1 — Linux / macOS / Windows および Prism Launcher / Freesm Launcher でのファイルレベル操作が
実装・検証済みです。インスタンス作成、Modrinth / CurseForge の依存解決つき導入、更新チェック、
クロスソース重複整理（`cross_check_mods`、`dedupe_mod`）、Modpack の取り込み・書き出し
（`.mrpack` / CurseForge zip）、ローカル Java 検出・診断、`servers.dat` 編集、翻訳支援ツールまでを
一通り備えています。ブリッジ対応ランチャーが稼働している場合は、Phase 2 のライブ操作も自動的に併用されます。
再現可能なスモークテストが `scripts/smoke.mjs` にあります。

## ライセンス

MIT
