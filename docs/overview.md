# OrangeBot-TS プロジェクト概要

## はじめに

OrangeBot-TS は、Orange Server 向けの多機能 Discord Bot です。TypeScript で開発されており、ボイスチャンネル管理、ガチャシステム、音楽再生、天気予報、AI チャットなど多彩な機能を提供します。

## 技術スタック

| カテゴリ | 技術 |
|---|---|
| 言語 | TypeScript 5.8 |
| Bot フレームワーク | discord.js v14 |
| Web サーバー | Express v5 |
| ORM | TypeORM v0.3 |
| データベース | MariaDB |
| AI | LiteLLM プロキシ (openai SDK で接続) |
| 音楽再生 | @discordjs/voice / youtubei.js (Innertube) / yt-dlp |
| 読み上げ (TTS) | VOICEVOX / COEIROINK (`packages/speak`)。エンジンは podman Quadlet で起動 (`containers/`) |
| スケジューラ | node-cron |

## 主要機能

- **ボイスチャンネル管理** - ロビーに参加すると自動でルームを作成、退出時に自動削除。作成時に「ゲームの選択」メッセージを投稿し、🎮 リアクションで VC ステータスにプレイ中のゲーム名を設定できる
- **ガチャシステム** - 毎日補充される抽選回数 (30 未満なら +10) でアイテムを引く
- **音楽再生** - YouTube の検索 (youtubei.js)・再生 (yt-dlp)、プレイリスト管理、ループ・シャッフル
- **AI チャット** - LiteLLM プロキシ経由で複数の LLM モデル (GPT / Claude 等。使用モデルは `config.ts` の `LITELLM.*_MODEL` で指定) を利用。Tool Calling により天気・ユーザーアクティビティ等のコンテキストを自動取得。計算が必要なときは隔離したコンテナで Python を実行 (`containers/python/build.sh` でイメージをビルドした場合)。応答待ちの間は「入力中...」を表示
- **天気予報** - OpenWeatherMap API による地域別天気予報
- **ゲーム** - ダイス、チンチロリン、チーム分け、ITO 等
- **読み上げ (TTS)** - 専用の読み上げ Bot (`packages/speak`) を HTTP で呼び出してテキストを読み上げ。VOICEVOX / COEIROINK 対応
- **管理機能** - ミュート、タイムアウト、ユーザー権限管理

## エントリーポイント

`packages/bot/src/app.ts` がメインのエントリーポイントです。起動時に以下を行います:

1. 必須の設定値 (Discord トークン・DB 接続情報など) を確認し、足りなければエラーを出して終了。未処理の Promise reject をログに残して終了するハンドラを登録
2. Express サーバーのセットアップ (Helmet, CORS, EJS テンプレート)
3. TypeORM による MariaDB 接続を開始 (`synchronize: false`、スキーマはマイグレーションで管理)。接続完了後にガチャアイテムを DB に投入 (`ItemRepository.init`) してメモリロード
4. Express の listen 開始
5. Discord Bot ログイン・イベントハンドラ登録
6. `ready` イベント内で、API キーの有無による機能切り替え → Cron ジョブの初期化 → ギルドの DB 登録 → ギルドごとに自動削除ルームの掃除とスラッシュコマンドの登録 → DM 用コマンドの登録 → メンバー情報の同期

あわせて終了処理 (`SIGTERM` / `SIGINT`) を登録します。順序は [issues.md](issues.md) #11 を参照してください。

読み上げ Bot のエントリーポイントは `packages/speak/src/app.ts` です。インスタンス別の JSON 設定 (`src/config/<name>.json`) を引数に取り、必須の設定値の確認 (`findMissingConfig`。足りなければ終了) → Express サーバー起動 → MariaDB 接続 (bot と同一 DB、`synchronize: false`) → Discord ログイン → ready で Cron ジョブの初期化・COEIROINK の話者 ID 取得・DM 用スラッシュコマンドの登録・在籍メンバーごとの DM チャンネル作成・ギルドごとの読み上げ Bot の登録 (`SpeakerRepository.registerSpeaker`)・読み上げタイマー (100ms ごとの `SpeakService.speak`) の開始を行います (ギルド用コマンドは現在登録していません)。インスタンスごとに別の Discord トークン / ポートで複数起動できます (例: lemon=4100, lime=4101)。

## モノレポ構成

pnpm workspace を採用しており、以下のパッケージで構成されています:

- `packages/bot` — Discord Bot 本体 (Express + Discord.js)
- `packages/shared` — 共有層 (TypeORM エンティティ / リポジトリ / DataSource ファクトリ / 共通型)
- `packages/speak` — 読み上げ Bot (VOICEVOX / COEIROINK)。bot から HTTP (`/speaker/call` 等) で呼び出され、複数インスタンス起動可能

## pnpm スクリプト

ルートから実行するスクリプト:

```bash
pnpm build              # 全パッケージをビルド (pnpm -r build, shared → bot/speak の順)
pnpm clean              # 全パッケージの dist を削除
pnpm dev                # Bot を nodemon で開発モード起動 (事前に shared のビルドが必要)
pnpm dev:speak          # 読み上げ Bot を開発モード起動 (src/config/dev.json を使用。example.json.template をコピーして作成し、事前に shared をビルドしておく)
pnpm lint               # 全パッケージに対して ESLint
pnpm smoke-test         # Bot の起動疎通確認 (事前に shared のビルドが必要)
pnpm test               # ユニットテスト (vitest)。現状テストがあるのは shared のみ (bot は passWithNoTests、speak は test スクリプトなし)
pnpm test:integration   # インテグレーションテスト (要テスト用 DB)
pnpm test:db:up         # テスト用 MariaDB を docker compose で起動
pnpm test:db:down       # テスト用 MariaDB を停止・破棄
pnpm tts:up             # VOICEVOX / COEIROINK の systemd user unit を起動 (要: 事前の Quadlet 設置)
pnpm tts:down           # VOICEVOX / COEIROINK の systemd user unit を停止
pnpm tts:status         # VOICEVOX / COEIROINK の systemd user unit の状態を表示
```

`tts:*` は `systemctl --user` で `orangebot-voicevox` / `orangebot-coeiroink` を操作します。初回は `containers/install.sh` で Quadlet ユニットを設置し、COEIROINK を使う場合は `containers/coeiroink/build.sh` でイメージをローカルビルドしておく必要があります。手順は [containers/README.md](../containers/README.md) を参照してください。

本番は systemd の user unit (`orangebot-bot` / `orangebot-speak@<name>`) で動かします。落ちたら自動で再起動し、マシンの再起動後も自動で立ち上がります。設置は `systemd/install.sh`、更新は手動 (`git pull` → `pnpm install` → `pnpm build` → `systemctl --user restart`) です。手順は [systemd/README.md](../systemd/README.md) を参照してください。

```bash
./systemd/install.sh lemon lime                          # 設置 + enable (bot と読み上げ bot lemon / lime)
systemctl --user restart orangebot-bot 'orangebot-speak@*'  # 更新後の再起動
journalctl _SYSTEMD_USER_UNIT=orangebot-bot.service -f  # ログ
```

`start.sh` は systemd を使わずにその場で動かす場合の起動スクリプトです。`git pull` → `pnpm install` → `pnpm run build` の後、プロセスが落ちても自動で再起動します:

```bash
./start.sh bot            # メインの bot
./start.sh speak lemon    # 読み上げ bot (src/config/lemon.json)
```

Bot パッケージ単体での操作:

```bash
pnpm --filter @orangebot/bot start         # ビルド成果物を実行
pnpm --filter @orangebot/bot smoke-test    # 起動 〜 シャットダウンの疎通確認
```

読み上げ Bot (speak) 単体での操作:

```bash
pnpm --filter @orangebot/speak build                          # ビルド
pnpm --filter @orangebot/speak start src/config/<name>.json   # インスタンス別設定で起動
```

shared パッケージのマイグレーション CLI:

```bash
pnpm --filter @orangebot/shared migration:show      # 適用済み/未適用の一覧
pnpm --filter @orangebot/shared migration:generate src/migrations/<Name>
pnpm --filter @orangebot/shared migration:run
pnpm --filter @orangebot/shared migration:revert
```
