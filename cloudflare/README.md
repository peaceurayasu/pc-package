# Cloudflare Pages 版（管理画面）

管理画面の「見た目と動き」を Cloudflare Pages から配り、データの読み書きだけを今まで通り GAS に任せる形（v0.169.0〜）。
GAS の画面は表示のたびに Google の外枠と iframe を通るので遅い。Pages なら、CSS・JS が端末に1年残り、2回目からはほぼ一瞬で開く。
GAS のウェブアプリ版も、そのまま並行して使える（同じデータ・同じログイン）。

## しくみ

- `npm run build:cf` が、`Admin*.html` から `cloudflare/dist` を作る（中身は GAS 版と同じソース）。
- 画面の `google.script.run` は `cf-shim.js` が `/api` への POST に置き換える。
- `/api` は `functions/api.js` が受け、GAS の `doPost`（`?api=1`）へ中継する。GAS 側は `Api.gs` の一覧にある関数だけを動かす。
- お客さま用リンク（`?t=…`）は `/portal` から GAS のページへ回す。
- GAS の URL はリポジトリに置かない。Pages の環境変数 `GAS_URL` に入れる。

## はじめの設定（1回だけ）

1. GAS に v0.169.0 のファイルを全部入れる（`Api.gs` は新しく作る）。「デプロイを管理」→ 今のデプロイを編集 →「新バージョン」でデプロイ。URL は変わらない。
2. Cloudflare のダッシュボード →「Workers & Pages」→「作成」→「Pages」→「Git に接続」で、このリポジトリを選ぶ。
3. ビルドの設定：
   - 本番ブランチ：`main`
   - ルートディレクトリ：`cloudflare`
   - ビルドコマンド：`cd .. && npm ci && npm run build:cf`
   - 出力ディレクトリ：`dist`
4. 「設定」→「変数とシークレット」に `GAS_URL` を足す（値は `https://script.google.com/macros/s/…/exec`）。種類は「シークレット」でよい。
5. もう一度デプロイして、`https://〈名前〉.pages.dev` を開く。ログインできれば完了。

## Workers で動かす場合（ダッシュボードで「Worker」として作った時）

「デプロイ コマンド：npx wrangler deploy」がある画面なら Workers。`wrangler.jsonc` と `worker.js` で同じように動く。

- ルートディレクトリ：`cloudflare`
- ビルドコマンド：`cd .. && npm ci && npm run build:cf`
- デプロイコマンド：`npx wrangler deploy`
- `wrangler.jsonc` の `name` を、ダッシュボードの Worker 名と同じにする（今は `pcinfotool`）
- 「設定」→「変数とシークレット」に `GAS_URL`（シークレット）
- 「設定」→「ビルド」→「ブランチ制御」の本番ブランチを、`main` にする（v0.187.0〜。GitHub の既定ブランチも main）

## 新しい版を出す時

GAS と Pages は、必ず同じ版にそろえる。GAS を新バージョンでデプロイ → ブランチに push（Pages が自動で作り直す）。
版がずれていると、画面に「サーバー（GAS）v… と、この画面 v… の版が違います」と出る。

## 気をつけること

- 写真・PDF の送り先も GAS（`/api` 経由）。1回の送信は 30MB まで。
- 開いた瞬間は、この端末に残っている「前回の画面」を出し、裏で最新に入れ替える。入れ替わるまでの数秒は、保存や読み込みはログインが済むのを待ってから動く。
- 手元で試す時：`npm run build:cf` のあと、`cd cloudflare && npx wrangler pages dev dist --binding GAS_URL=…`（wrangler は別に入れる。functions フォルダも一緒に動く）。

## 手元で画面を試す（サンプルデータ）

`npm run dev` で http://localhost:8787/ が開く。GAS をメモリの中の表（サンプルの顧客5社など）で動かすので、本物のデータには触らない。
ログインは `admin` / `demo-pass-1234`。写真・ドライブ・メールなど Google のサービスを使う操作は動かない。
