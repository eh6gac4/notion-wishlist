# notion-wishlist

欲しいものリストを Web 上で閲覧・編集するためのツール。

本番: <https://wish.eh6gac4.work>（要ログイン）

- フロントエンド: Next.js 15 (App Router) + React 19 + Tailwind CSS
- バックエンド: Next.js Route Handlers から Cloudflare D1 を読み書き
- 認証: NextAuth.js v5 (Credentials)
- データの正本（Source of Truth）は Cloudflare D1

## データベース

D1 の `notion-wishlist` にアイテム（`items`）と AI 分析履歴（`analyses`）を保存します。スキーマは `migrations/` を参照してください。

## セットアップ

```bash
npm install
npm run dev
```

ブラウザで <http://localhost:3004> を開きます。

## ダミーデータモード

`USE_MOCK_DATA` が未設定のときは、メモリ内のダミーデータで動作します。明示的に切り替える場合は `.env.local` に設定します。

```bash
USE_MOCK_DATA=1   # 強制的にダミー
USE_MOCK_DATA=0   # D1 を使う（DB バインディングが必要）
```

ダミーデータは Next.js プロセス上のメモリに保持され、追加・編集・削除も反映されますが、サーバー再起動でリセットされます。ヘッダに「ダミーデータ」バッジが表示されます。

## 機能

- 一覧表示（カード形式、価格・優先度バッジ・ステータスバッジ・購入予定日）
- 絞り込み: アクティブのみ / すべて / 各ステータス
- 並び替え: 優先度 / 購入予定日 / 更新日 / 価格昇降順
- 品名での検索
- 新規追加（インラインフォーム）
- インライン編集（品名・URL・価格・購入予定日）
- ステータス・優先度のワンクリック変更
- アーカイブ（データを保持し、一覧から除外）
- 表示中の合計金額表示
- AI 分析（Gemini による「買うべきか」判定 → 分析履歴へ保存）

## AI 分析機能

詳細ダイアログの「分析する」ボタンを押すと、Gemini API がアイテム情報（品名・価格・優先度・登録経過日数・メモ等）を踏まえて「買う／見送る／保留」の結論と理由を返し、結果と分析日時を D1 に追記します。

ダイアログでは、過去の分析履歴を新しい順に表示します。

- 環境変数 `GEMINI_API_KEY` を設定（モックモード時は未設定でもダミー分析が返る）
- モデルは既定で `gemini-3.5-flash`。`GEMINI_MODEL` で上書き可能
- Cloudflare Workers では `npm run cf:secret -- GEMINI_API_KEY` で secret として登録

## API

| メソッド | パス | 用途 |
| --- | --- | --- |
| `GET` | `/api/items` | 全件取得 |
| `POST` | `/api/items` | 1 件作成 |
| `PATCH` | `/api/items/[id]` | 部分更新 |
| `DELETE` | `/api/items/[id]` | アーカイブ |
| `POST` | `/api/items/[id]/analyze` | AI 分析を実行し、結果を保存 |
| `GET` | `/api/items/[id]/analyses` | 過去の AI 分析履歴を取得 |

### MCP

Muse などの MCP クライアントから `/api/mcp` に Streamable HTTP で接続できます。
サーバーに `MCP_TOKEN` を設定し、クライアントから `Authorization: Bearer <token>` を送信してください。

ツールは `list_items`（一覧・検索）、`get_item`（取得）、`create_item`（作成）、`update_item`（部分更新）、`archive_item`（アーカイブ）です。

## コマンド

```bash
npm run dev        # 開発サーバー
npm run build      # 本番ビルド
npm run start      # 本番起動
npm run typecheck  # 型チェック
npm run lint       # Lint
```

## Cloudflare Workers へのデプロイ

本番環境は [Cloudflare Workers](https://developers.cloudflare.com/workers/) 上で
[`@opennextjs/cloudflare`](https://opennext.js.org/cloudflare) アダプタを通して動かしている。
静的アセットは Workers Assets バインディングから配信され、Route Handlers は同じ Worker 内で実行される。

### 認証は API トークン方式

`wrangler login` のブラウザ認証は使わず、API トークンを `.env.local` に置いて
`dotenv-cli` 経由で `wrangler` に渡す（CI でもローカルでも同じ流れ）。

1. <https://dash.cloudflare.com/profile/api-tokens> で API トークンを作成。
   テンプレ「Edit Cloudflare Workers」、または最低限以下の権限:
   - Account → Workers Scripts: **Edit**
   - Account → Workers KV Storage: **Edit**
   - User → User Details: **Read**
2. <https://dash.cloudflare.com/> 右上の **Account ID** をコピー。
3. `.env.local` に追記:

```bash
CLOUDFLARE_API_TOKEN=cf_xxx
CLOUDFLARE_ACCOUNT_ID=xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx
```

`npm run cf:*` スクリプトは `dotenv -e .env.local --` で `wrangler` を起動するので、
シェルに `export` する必要はない。

### 初期セットアップ（1 回だけ）

`wrangler.jsonc` で D1 の `notion-wishlist` を `DB` としてバインドします。本番では `USE_MOCK_DATA=0` を指定しています。初回はスキーマを適用してください。

```bash
npx wrangler d1 migrations apply notion-wishlist --remote
```

既存の Notion データを移行する場合は、スキーマ適用後に次のコマンドを一度実行します。`NOTION_TOKEN` は移行元データベースにアクセスできるインテグレーショントークンです。

```bash
NOTION_TOKEN=... node scripts/migrate-from-notion.mjs > migrate-data.sql
npx wrangler d1 execute notion-wishlist --remote --file=migrate-data.sql
```

### ローカルプレビュー（Workers ランタイムで動かす）

```bash
# .dev.vars が未作成の場合に、ローカル Workers 用の設定をコピー
cp -n .dev.vars.example .dev.vars

npx wrangler d1 migrations apply notion-wishlist --local
npm run cf:preview
```

### デプロイ

```bash
npm run cf:deploy
```

内部で `opennextjs-cloudflare build` → `wrangler deploy` を実行する。
ビルド成果物は `.open-next/` 以下に出る（gitignore 済み）。

### 型生成

`wrangler.jsonc` のバインディングや `vars` を変えたあとは、TypeScript 側の型を再生成する:

```bash
npm run cf:typegen
```

`worker-configuration.d.ts` が更新される（gitignore 済み・各自で生成）。
