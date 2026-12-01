# メール開封・リンククリック計測システム

ロリポップ独自ドメインのメールアドレスを Gmail Web の送信元として利用し、Chrome 拡張・Cloudflare Workers・Google Apps Script (GAS)・スプレッドシート・単一ページダッシュボードで構成するメール開封・リンククリック計測システム（仕様書 v1.0 準拠）です。

## 構成

- `extension/` — Chrome 拡張機能 (Manifest V3)
  - `manifest.json`, `background.js`, `content.js`, `content.css`, `options.html`, `options.js`, `icons/`
- `workers/` — Cloudflare Workers 計測・転送エンドポイント
  - `wrangler.toml`, `package.json`, `src/index.js`
- `gas/` — Google Apps Script API・集計・ダッシュボード
  - `appsscript.json`, `Code.gs`, `Config.gs`, `Crypto.gs`, `SheetRepo.gs`, `ExtensionApi.gs`, `IngestApi.gs`, `DashboardApi.gs`, `Maintenance.gs`, `Dashboard.html`
- `docs/` — 導入・検証ドキュメント
  - `SETUP.md` (初期設定手順)
  - `VERIFICATION.md` (検証手順・受入テスト T01〜T20)
- `tests/` — 自動テストスイート (`node --test`)

## テストの実行

Node.js 22 以降を使用してローカルでテストを実行できます（外部パッケージのインストール不要）。

```bash
node --test tests/run_tests.mjs
```
