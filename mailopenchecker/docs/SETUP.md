# 初期設定手順 (SETUP.md)

本手順は仕様書 第15章に基づき、スプレッドシート・GAS・Cloudflare Workers・Chrome 拡張機能を順に設定します。

## 1. 秘密鍵の準備（4種・各32バイト以上）

用途ごとに独立した32バイト以上の乱数文字列を生成します（PowerShell / Node.js 等）。

```bash
node -e "const c=require('crypto'); for (const k of ['EXTENSION_KEY','DASHBOARD_KEY','INGEST_HMAC_KEY','TRACKING_SIGN_KEY']) console.log(k + '=' + c.randomBytes(32).toString('base64url'))"
```

## 2. スプレッドシートの作成と GAS 公開

1. Google スプレッドシートを新規作成し、**リンクを知っている人に公開しない（所有者のみ管理）** 設定のまま URL から `SPREADSHEET_ID` を控えます。
2. Google Apps Script プロジェクトを作成し、`gas/` 配下のファイル（`appsscript.json`, `Code.gs`, `Config.gs`, `Crypto.gs`, `SheetRepo.gs`, `ExtensionApi.gs`, `IngestApi.gs`, `DashboardApi.gs`, `Maintenance.gs`, `Dashboard.html`）をすべて配置します。
3. GAS の「プロジェクトの設定」→「スクリプト プロパティ」に以下を登録します。
   - `SPREADSHEET_ID`: 手順1のスプレッドシートID
   - `EXTENSION_KEY`: 手順1で生成した拡張用キー
   - `DASHBOARD_KEY`: 手順1で生成した管理画面用キー
   - `INGEST_HMAC_KEY`: 手順1で生成した Workers 通知署名キー
   - `TRACKING_SIGN_KEY`: 手順1で生成した計測 URL 署名キー
   - `TRACKING_KEY_VERSION`: `1`
   - `WORKERS_BASE_URL`: 手順3の Workers デプロイ後に設定（例: `https://mail-open-checker.<subdomain>.workers.dev`）
4. GAS エディタから `initSpreadsheet` 関数を手動実行し、`Messages` / `Links` / `Events` の3シートとヘッダーを作成します。
5. 日次メンテナンスを有効にするため、`createDailyCleanupTrigger` 関数を1回実行します（365日超過データのバックアップおよび削除）。
6. 「デプロイ」→「新しいデプロイ」→「ウェブアプリ」を選択します。
   - 次のユーザーとして実行: **自分（所有者）**
   - アクセスできるユーザー: **全員（匿名ユーザーを含む）**
   - 発行された Web アプリ URL（`https://script.google.com/macros/s/.../exec`）を控えます。
   - ※ 組織ポリシーで匿名公開が禁止されている場合、本構成の前提条件を満たさないため公開方式を再設計してください。

## 3. Cloudflare Workers の設定と公開

1. `workers/` ディレクトリでログインおよび Secrets 登録を行います。
   ```bash
   cd workers
   npx wrangler login
   npx wrangler secret put GAS_WEBAPP_URL
   npx wrangler secret put INGEST_HMAC_KEY
   npx wrangler secret put TRACKING_SIGN_KEY
   ```
   ※ `INGEST_HMAC_KEY` と `TRACKING_SIGN_KEY` は GAS スクリプトプロパティと**完全一致**させてください。
   ※ 旧鍵を保持してローテーションする場合は `TRACKING_OLD_SIGN_KEYS` に JSON（例: `{"1":"<旧鍵>"}`）を登録し、`wrangler.toml` / GAS の `TRACKING_KEY_VERSION` を更新します。
2. デプロイします。
   ```bash
   npx wrangler deploy
   ```
3. 発行された Workers 公開 URL（`https://...workers.dev` または独自ドメイン）を GAS スクリプトプロパティ `WORKERS_BASE_URL` に設定します（末尾スラッシュなし）。
4. `workers/wrangler.toml` の `[observability] enabled = false` により自動リクエストログで計測URL全文が保存されない状態であることを確認します。

## 4. Chrome 拡張機能の読み込みと接続確認

1. Chrome で `chrome://extensions/` を開き、「デベロッパー モード」をオンにします。
2. 「パッケージ化されていない拡張機能を読み込む」から `extension/` フォルダを選択します。
3. 拡張のオプション画面（またはツールバーアイコン）を開きます。
4. 以下を入力して「保存して接続確認」をクリックします。
   - **GAS WebアプリURL**: 手順2の `/exec` URL
   - **拡張用キー**: 手順1の `EXTENSION_KEY`
5. 「Workers公開URL」「APIバージョン: 1」「システム状態: 正常 (シート準備完了)」が表示されることを確認します。
6. Gmail Web (`https://mail.google.com/`) を再読み込みし、新規メール作成画面の「送信」ボタン横に「計測して送信」ボタンが表示されることを確認します。
