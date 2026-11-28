# CLAUDE.md

This file provides guidance to AI coding assistants (such as Antigravity) when working with code in this repository.

## プロジェクト概要

欲しいものリストの Web アプリ。Cloudflare D1 が正本（Source of Truth）で、サーバー側のデータ層が `DB` バインディングから読み書きする。スタックは Next.js 15 App Router + React 19 + Tailwind、認証は NextAuth v5 (Credentials)、本番は `@opennextjs/cloudflare` 経由で Cloudflare Workers にデプロイ。

UI・コメント・ドキュメントは日本語。編集時はこれに合わせること。

## コマンド

```bash
npm run dev          # next dev — ポートは 3004（デフォルトの 3000 ではない）
npm run build        # next build
npm run typecheck    # tsc --noEmit
npm run lint         # next lint
npm test             # vitest run（ユニット, jsdom）
npm run test:watch   # vitest 監視モード
npm run test:e2e     # playwright。USE_MOCK_DATA=1 で dev を自動起動
npm run test:e2e:ui  # playwright UI モード
npm run check        # typecheck + unit test（push 前に必ず）

# 単一テスト実行
npx vitest run tests/unit/Pill.test.tsx
npx playwright test tests/e2e/smoke.spec.ts
npx playwright test -g "テスト名"

# Cloudflare（認証は .env.local 経由。`wrangler login` 不要。詳細は README）
npm run cf:preview   # build + workerd でローカル実行
npm run cf:deploy    # build + wrangler deploy
npm run cf:typegen   # wrangler.jsonc を編集したら worker-configuration.d.ts を再生成
npm run cf:secret -- GEMINI_API_KEY  # Workers の secret を登録
```

CI（`.github/workflows/ci.yml`）は PR ごとに `verify`（typecheck → test → `USE_MOCK_DATA=1` での build）と `e2e` を走らせる。両方 green でないとマージ不可。

## アーキテクチャ

### データ層 — 必ず `lib/store.ts` を経由する

`lib/store.ts` は `lib/env.ts` の `isMockMode()` を見て `lib/d1.ts`（D1）か `lib/mock.ts`（メモリ内ストア）に振り分ける。**Route Handler とコンポーネントは `lib/store.ts` から import すること。**

`USE_MOCK_DATA` が未設定、`1`、または `true` の場合はモックで動く。素の `npm run dev` と Playwright はこの経路を使う。`0` または `false` を明示すると D1 を使い、`DB` が取得できなければエラーを返す。

モックストアは `globalThis.__wishlistMockStore` に置いてあるので Next.js の dev ホットリロードでは生き残るが、サーバ完全再起動でリセットされる。

### D1 スキーマとデータ移行

スキーマは `migrations/` に置く。`items` にアイテムを格納し、アーカイブは `archived = 1` で一覧から除外する。`analyses` に分析履歴を追記し、挿入順で取得する。ステータスと優先度の選択肢は `lib/types.ts` に定義する。

既存の Notion データは、移行作業時に `scripts/migrate-from-notion.mjs` で D1 用の SQL に変換できる。実行方法は README を参照。

### Cloudflare Workers の設定

`wrangler.jsonc` の `d1_databases` で `DB` をバインドし、`vars` の `USE_MOCK_DATA=0` で本番の D1 を有効にする。秘密値は `wrangler secret put` で登録する。`wrangler.jsonc` を編集したら `npm run cf:typegen` を実行する。

### 認証

NextAuth v5、Credentials プロバイダ 1 つで `config.ts` の `APP_USERNAME` / `APP_PASSWORD` を突き合わせる。JWT 戦略で access token は 15 分、refresh は 30 日（`auth.ts` の `jwt` callback で処理）— access が切れても refresh が有効なら再認証なしで access の expiry だけ伸ばす。

`middleware.ts` は未認証リクエストを `/login` にリダイレクトし、静的・API・PWA 関連の固定パスは `matcher` で除外する。**`NODE_ENV !== "production"` かつ（モックモードまたは `DISABLE_AUTH=1`）の時は認証を完全にバイパスする** — つまり dev のモックモードではログイン不要。

`/api/login`（`/api/auth/[...nextauth]` とは別のフォーム POST 用）は `lib/rate-limit.ts` の IP ごとの失敗カウンタを噛ませている（5 回失敗で 30 分ロック）。カウンタはメモリ内 `Map` なので Workers の isolate ごとにリセットされる — 厳密な制限ではなく「最初の防御層」。

### クライアント

`app/page.tsx` は Server Component で、`listItems()` で取得して Client Component の `components/WishlistApp.tsx` に渡す。`WishlistApp` が UI 状態（フィルタ・ソート・クエリ・items）を全部持ち、楽観的更新を使う：ローカル state を先に変更し、PATCH/DELETE を投げ、失敗したら直前の配列にロールバック。変更系アクションを足す時はこのパターンを踏襲する。

### PWA / Service Worker

`@serwist/next` が `app/sw.ts` を `public/sw.js` にコンパイルする。**dev では SW を無効化**（`next.config.ts`）。`app/sw.ts` には独自のランタイムキャッシュが 2 つ：`/api/items` GET 用の NetworkFirst（`cacheWillUpdate` でリダイレクト・非 JSON レスポンスを弾き、セッション切れの login リダイレクトをキャッシュに混入させない）と画像用の CacheFirst。document fallback は `/offline`。

SW の挙動を変える時は `serwist.skipWaiting + clientsClaim` の効果で次の遷移から新 SW が効くことを意識する — 古いクライアントが一時的に古いキャッシュにヒットする可能性がある。

## 規約

- 1 タスク = 1 ブランチ = 1 PR。ブランチ接頭辞は `feat/`, `fix/`, `chore/`, `refactor/`, `docs/`。`main` には Squash merge。
- テスト配置: `tests/unit/**/*.test.{ts,tsx}`（vitest, jsdom）と `tests/e2e/**/*.spec.ts`（playwright）。`@/*` エイリアスはリポジトリルートを指す（vitest と tsconfig 両方）。
- pre-commit フック失敗時は **新しいコミット**で修正する。`--amend` しない（CONTRIBUTING.md §7）。
- `/simplify` スキルは公式ワークフローの一部 — テストを書く前に変更ファイルに対して走らせる（CONTRIBUTING.md と PR テンプレ参照）。

## 開発時の注意点

- **秘匿ファイルの取り扱い**: `.env.local` などのローカル環境変数ファイルに対して `cp .env.example .env.local` のような上書き操作を絶対に行わない。編集時は必ず中身を確認し、差分のみを追記すること。
- **AI連携時のプロンプト**: AIモデル（LLM）は現在時刻を正しく認識できないため、プロンプトには必ずアプリケーション側で取得した「現在の日付」を明示的に埋め込むこと。
