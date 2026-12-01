import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';

import worker, {
  TRANSPARENT_GIF_BYTES,
  handleRequest,
  sendEventWithRetry,
  detectAutomation,
  validateDestinationUrl
} from '../workers/src/index.js';
import { isValidGasWebAppUrl } from '../extension/background.js';

const require = createRequire(import.meta.url);
const extContentHooks = require('../extension/content.js');

const ROOT = path.resolve(import.meta.dirname, '..');

/**
 * Lightweight deterministic Google Apps Script runtime mock for testing all .gs files together.
 */
function createGasRuntime(initialProps = {}) {
  const scriptProps = new Map(Object.entries(initialProps));
  const cacheMap = new Map();
  const spreadsheets = new Map();
  const triggers = [];
  let lockBusy = false;

  class MockRange {
    constructor(sheet, startRow, startCol, numRows, numCols) {
      this.sheet = sheet;
      this.startRow = startRow;
      this.startCol = startCol;
      this.numRows = numRows;
      this.numCols = numCols;
    }
    getValues() {
      const out = [];
      for (let r = 0; r < this.numRows; r++) {
        const rowArr = this.sheet._rows[this.startRow - 1 + r] || [];
        const slice = [];
        for (let c = 0; c < this.numCols; c++) {
          const val = rowArr[this.startCol - 1 + c];
          slice.push(val === undefined ? '' : val);
        }
        out.push(slice);
      }
      return out;
    }
    setValues(values) {
      for (let r = 0; r < values.length; r++) {
        const targetRowIdx = this.startRow - 1 + r;
        while (this.sheet._rows.length <= targetRowIdx) {
          this.sheet._rows.push([]);
        }
        for (let c = 0; c < values[r].length; c++) {
          this.sheet._rows[targetRowIdx][this.startCol - 1 + c] = values[r][c];
        }
      }
      return this;
    }
    clearContent() {
      for (let r = 0; r < this.numRows; r++) {
        const targetRowIdx = this.startRow - 1 + r;
        if (!this.sheet._rows[targetRowIdx]) continue;
        for (let c = 0; c < this.numCols; c++) {
          this.sheet._rows[targetRowIdx][this.startCol - 1 + c] = '';
        }
      }
      // Trim trailing completely empty rows
      while (
        this.sheet._rows.length > 1 &&
        this.sheet._rows[this.sheet._rows.length - 1].every((v) => v === '' || v === undefined)
      ) {
        this.sheet._rows.pop();
      }
      return this;
    }
    setNumberFormat() { return this; }
    setFontWeight() { return this; }
  }

  class MockSheet {
    constructor(name) {
      this.name = name;
      this._rows = [];
      this.frozenRows = 0;
    }
    getName() { return this.name; }
    getLastRow() { return this._rows.length; }
    setFrozenRows(n) { this.frozenRows = n; }
    getRange(r, c, nr = 1, nc = 1) {
      return new MockRange(this, r, c, nr, nc);
    }
  }

  class MockSpreadsheet {
    constructor(id, name = 'Main') {
      this.id = id;
      this.name = name;
      this.sheets = new Map();
    }
    getId() { return this.id; }
    getSheetByName(name) { return this.sheets.get(name) || null; }
    insertSheet(name) {
      const s = new MockSheet(name);
      this.sheets.set(name, s);
      return s;
    }
  }

  const mainSs = new MockSpreadsheet(initialProps.SPREADSHEET_ID || 'ss-test-1');
  spreadsheets.set(mainSs.id, mainSs);

  function toSignedBytes(buf) {
    return Array.from(buf, (b) => (b > 127 ? b - 256 : b));
  }
  function fromSignedBytes(arr) {
    return Buffer.from(arr.map((b) => (b < 0 ? b + 256 : b)));
  }

  const sandbox = {
    console,
    Date,
    Math,
    JSON,
    Object,
    Array,
    String,
    Number,
    Boolean,
    RegExp,
    Error,
    parseInt,
    parseFloat,
    isNaN,
    Utilities: {
      DigestAlgorithm: { SHA_256: 'SHA_256' },
      getUuid: () => crypto.randomUUID(),
      newBlob: (data) => {
        const buf = typeof data === 'string' ? Buffer.from(data, 'utf8') : fromSignedBytes(data);
        return {
          getBytes: () => toSignedBytes(buf),
          getDataAsString: () => buf.toString('utf8')
        };
      },
      base64EncodeWebSafe: (bytes) => fromSignedBytes(bytes).toString('base64url'),
      base64DecodeWebSafe: (str) => toSignedBytes(Buffer.from(str, 'base64url')),
      computeHmacSha256Signature: (msgBytes, keyBytes) => {
        const hmac = crypto.createHmac('sha256', fromSignedBytes(keyBytes));
        hmac.update(fromSignedBytes(msgBytes));
        return toSignedBytes(hmac.digest());
      },
      computeDigest: (_alg, msgBytes) => {
        const hash = crypto.createHash('sha256').update(fromSignedBytes(msgBytes)).digest();
        return toSignedBytes(hash);
      }
    },
    PropertiesService: {
      getScriptProperties: () => ({
        getProperty: (k) => (scriptProps.has(k) ? scriptProps.get(k) : null),
        setProperty: (k, v) => scriptProps.set(k, String(v))
      })
    },
    CacheService: {
      getScriptCache: () => ({
        get: (k) => {
          const entry = cacheMap.get(k);
          if (!entry) return null;
          if (Date.now() > entry.exp) {
            cacheMap.delete(k);
            return null;
          }
          return entry.val;
        },
        put: (k, v, ttlSec = 600) => {
          cacheMap.set(k, { val: String(v), exp: Date.now() + ttlSec * 1000 });
        }
      })
    },
    LockService: {
      getScriptLock: () => ({
        tryLock: () => !lockBusy,
        releaseLock: () => {}
      })
    },
    SpreadsheetApp: {
      openById: (id) => {
        const ss = spreadsheets.get(id);
        if (!ss) throw new Error('Spreadsheet not found: ' + id);
        return ss;
      },
      create: (name) => {
        const id = 'backup-' + crypto.randomUUID().slice(0, 8);
        const ss = new MockSpreadsheet(id, name);
        spreadsheets.set(id, ss);
        return ss;
      }
    },
    ScriptApp: {
      getProjectTriggers: () => triggers.slice(),
      deleteTrigger: (t) => {
        const idx = triggers.indexOf(t);
        if (idx !== -1) triggers.splice(idx, 1);
      },
      newTrigger: (fnName) => ({
        timeBased: () => ({
          everyDays: () => ({
            atHour: () => ({
              create: () => triggers.push({ getHandlerFunction: () => fnName })
            })
          })
        })
      })
    },
    ContentService: {
      MimeType: { JSON: 'application/json' },
      createTextOutput: (txt) => ({
        setMimeType: () => ({
          getContent: () => txt
        })
      })
    },
    HtmlService: {
      XFrameOptionsMode: { DEFAULT: 'DEFAULT' },
      createHtmlOutputFromFile: (name) => ({
        _file: name,
        setTitle: function() { return this; },
        setXFrameOptionsMode: function() { return this; }
      })
    }
  };

  vm.createContext(sandbox);
  const gsFiles = [
    'Config.gs',
    'Crypto.gs',
    'SheetRepo.gs',
    'ExtensionApi.gs',
    'IngestApi.gs',
    'DashboardApi.gs',
    'Maintenance.gs',
    'Code.gs'
  ];
  for (const file of gsFiles) {
    const code = fs.readFileSync(path.join(ROOT, 'gas', file), 'utf8');
    vm.runInContext(code, sandbox, { filename: file });
  }

  return {
    sandbox,
    spreadsheets,
    mainSs,
    triggers,
    setLockBusy: (v) => { lockBusy = v; },
    postJson: (obj) => {
      const out = sandbox.doPost({ postData: { contents: JSON.stringify(obj) } });
      return JSON.parse(out.getContent());
    }
  };
}

function defaultSecrets() {
  return {
    SPREADSHEET_ID: 'ss-test-1',
    EXTENSION_KEY: 'ext-secret-key-32bytes-minimum-len-01',
    DASHBOARD_KEY: 'dash-secret-key-32bytes-minimum-len-02',
    INGEST_HMAC_KEY: 'ingest-hmac-key-32bytes-minimum-len-03',
    TRACKING_SIGN_KEY: 'tracking-sign-key-32bytes-minimum-len-04',
    TRACKING_KEY_VERSION: '1',
    WORKERS_BASE_URL: 'https://tracker.example.workers.dev'
  };
}

function makeWorkerEnv(gasRuntime, overrides = {}) {
  const props = defaultSecrets();
  return {
    GAS_WEBAPP_URL: 'https://script.google.com/macros/s/MOCK_DEPLOY/exec',
    INGEST_HMAC_KEY: props.INGEST_HMAC_KEY,
    TRACKING_SIGN_KEY: props.TRACKING_SIGN_KEY,
    TRACKING_KEY_VERSION: props.TRACKING_KEY_VERSION,
    ...overrides
  };
}

function makeGasFetchMock(gasRuntime) {
  return async (_url, init) => {
    const parsed = JSON.parse(init.body);
    const result = gasRuntime.postJson(parsed);
    return new Response(JSON.stringify(result), {
      status: 200,
      headers: { 'Content-Type': 'application/json' }
    });
  };
}

test('T01 & Extension API: health, register_message idempotency, conflict, and auth rejection', () => {
  const rt = createGasRuntime(defaultSecrets());
  rt.sandbox.initSpreadsheet();

  // Bad extension key rejected
  const badHealth = rt.postJson({
    api_version: 1,
    action: 'health',
    extension_key: 'wrong-key',
    request_id: 'r0',
    payload: {}
  });
  assert.equal(badHealth.ok, false);
  assert.equal(badHealth.error_code, 'UNAUTHORIZED');

  // Good health check does not expose secret keys
  const health = rt.postJson({
    api_version: 1,
    action: 'health',
    extension_key: defaultSecrets().EXTENSION_KEY,
    request_id: 'r1',
    payload: {}
  });
  assert.equal(health.ok, true);
  assert.equal(health.data.system_status, 'ok');
  assert.equal(health.data.workers_base_url, 'https://tracker.example.workers.dev');
  assert.equal(JSON.stringify(health).includes(defaultSecrets().TRACKING_SIGN_KEY), false);

  // Register message + idempotent replay
  const regReq = {
    api_version: 1,
    action: 'register_message',
    extension_key: defaultSecrets().EXTENSION_KEY,
    request_id: 'req-123',
    payload: {
      device_id: 'dev-1',
      sender_email: 'info@lolipop-domain.jp',
      recipient_email: 'user@example.com',
      subject: 'テスト件名',
      urls: ['https://example.com/a?x=1#top', 'https://example.com/b'],
      preparation_hash: 'hash-abc'
    }
  };
  const r1 = rt.postJson(regReq);
  assert.equal(r1.ok, true);
  assert.equal(r1.data.links.length, 2);
  assert.match(r1.data.open_url, /^https:\/\/tracker\.example\.workers\.dev\/o\/.+\.gif$/);
  assert.match(r1.data.links[0].tracking_url, /^https:\/\/tracker\.example\.workers\.dev\/c\/.+$/);

  const r2 = rt.postJson(regReq);
  assert.equal(r2.ok, true);
  assert.equal(r2.data.idempotent_replay, true);
  assert.equal(r2.data.message_id, r1.data.message_id);
  assert.equal(r2.data.open_url, r1.data.open_url);
  assert.equal(rt.mainSs.getSheetByName('Messages').getLastRow(), 2); // header + 1 row

  // Same request_id with changed content -> CONFLICT
  const conflict = rt.postJson({
    ...regReq,
    payload: { ...regReq.payload, subject: '改変件名' }
  });
  assert.equal(conflict.ok, false);
  assert.equal(conflict.error_code, 'CONFLICT');
});

test('T07, T08, T09, T10, T11, T12: Cross-component GAS <-> Workers open/click tracking & security', async () => {
  const rt = createGasRuntime(defaultSecrets());
  rt.sandbox.initSpreadsheet();
  const env = makeWorkerEnv(rt);
  const fetchFn = makeGasFetchMock(rt);

  const destJapanese = 'https://example.com/記事?q=テスト&page=2#見出し';
  const reg = rt.postJson({
    api_version: 1,
    action: 'register_message',
    extension_key: defaultSecrets().EXTENSION_KEY,
    request_id: 'req-e2e-1',
    payload: {
      device_id: 'dev-1',
      sender_email: 'sales@lolipop-test.jp',
      recipient_email: 'client@example.net',
      subject: 'ご案内',
      urls: [destJapanese],
      preparation_hash: 'hash-1'
    }
  });
  assert.equal(reg.ok, true);
  const msgId = reg.data.message_id;

  // Send requested + confirm sent
  assert.equal(rt.postJson({
    api_version: 1,
    action: 'mark_send_requested',
    extension_key: defaultSecrets().EXTENSION_KEY,
    request_id: 'req-e2e-1',
    payload: { message_id: msgId, preparation_hash: 'hash-1' }
  }).ok, true);

  assert.equal(rt.postJson({
    api_version: 1,
    action: 'confirm_sent',
    extension_key: defaultSecrets().EXTENSION_KEY,
    request_id: 'req-e2e-2',
    payload: { message_id: msgId, confirmation_source: 'gmail_ui' }
  }).ok, true);

  // T07: Open pixel GET returns valid 1x1 transparent GIF with no-store
  const openRes = await handleRequest(
    new Request(reg.data.open_url, {
      method: 'GET',
      headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36' }
    }),
    env,
    null,
    { fetchFn }
  );
  assert.equal(openRes.status, 200);
  assert.equal(openRes.headers.get('Content-Type'), 'image/gif');
  assert.equal(openRes.headers.get('Cache-Control'), 'no-store, max-age=0');
  const gifBuf = new Uint8Array(await openRes.arrayBuffer());
  assert.deepEqual(gifBuf, TRANSPARENT_GIF_BYTES);
  assert.equal(Buffer.from(gifBuf.slice(0, 6)).toString('ascii'), 'GIF89a');

  // HEAD on open pixel: empty body and does NOT record event
  const headOpenRes = await handleRequest(new Request(reg.data.open_url, { method: 'HEAD' }), env, null, { fetchFn });
  assert.equal(headOpenRes.status, 200);
  assert.equal((await headOpenRes.arrayBuffer()).byteLength, 0);
  assert.equal(rt.mainSs.getSheetByName('Events').getLastRow(), 2); // Only the 1 GET open event

  // Invalid signature on open pixel: returns GIF, saves NO event
  const tamperedOpen = reg.data.open_url.replace(/\.gif$/, 'X.gif');
  const badOpenRes = await handleRequest(new Request(tamperedOpen, { method: 'GET' }), env, null, { fetchFn });
  assert.equal(badOpenRes.status, 200);
  assert.equal(rt.mainSs.getSheetByName('Events').getLastRow(), 2);

  // T09 & T10: Click tracking redirect preserves Japanese/query/fragment URL with 302 & Referrer-Policy
  const clickUrl = reg.data.links[0].tracking_url;
  const clickRes = await handleRequest(
    new Request(clickUrl, {
      method: 'GET',
      headers: { 'User-Agent': 'Mozilla/5.0 Chrome/131.0' }
    }),
    env,
    null,
    { fetchFn }
  );
  assert.equal(clickRes.status, 302);
  assert.equal(clickRes.headers.get('Cache-Control'), 'no-store, max-age=0');
  assert.equal(clickRes.headers.get('Referrer-Policy'), 'no-referrer');
  assert.equal(clickRes.headers.get('Location'), new URL(destJapanese).toString());
  assert.equal(rt.mainSs.getSheetByName('Events').getLastRow(), 3); // open + click

  // T11: Tampered click token or wrong purpose token -> HTTP 400, no redirect, no event
  const tamperedClick = clickUrl.slice(0, -2) + 'ZZ';
  const badClickRes = await handleRequest(new Request(tamperedClick, { method: 'GET' }), env, null, { fetchFn });
  assert.equal(badClickRes.status, 400);
  assert.equal(badClickRes.headers.get('Location'), null);

  const openTokenAsClick = reg.data.open_url.replace('/o/', '/c/').replace(/\.gif$/, '');
  const crossPurposeRes = await handleRequest(new Request(openTokenAsClick, { method: 'GET' }), env, null, { fetchFn });
  assert.equal(crossPurposeRes.status, 400);

  // T12: Duplicate event_id sent 3 times -> 1 row saved in Events
  const dupEvent = {
    schema_version: 1,
    event_id: 'dup-evt-999',
    event_type: 'open',
    message_id: msgId,
    link_id: '',
    observed_at: new Date().toISOString(),
    user_agent: 'TestAgent',
    is_suspected_automation: false,
    exclusion_reason: ''
  };
  const rDup1 = await sendEventWithRetry(env, dupEvent, { fetchFn, retryDelays: [1, 1] });
  const rDup2 = await sendEventWithRetry(env, dupEvent, { fetchFn, retryDelays: [1, 1] });
  const rDup3 = await sendEventWithRetry(env, dupEvent, { fetchFn, retryDelays: [1, 1] });
  assert.equal(rDup1.ok, true);
  assert.equal(rDup2.duplicate, true);
  assert.equal(rDup3.duplicate, true);
  assert.equal(rt.mainSs.getSheetByName('Events').getLastRow(), 4); // header + open + click + 1 dup-evt-999
});

test('T11 (Workers & GAS): Reject unsafe URL schemes, credentials, and missing message_id without creating dummy rows', async () => {
  const rt = createGasRuntime(defaultSecrets());
  rt.sandbox.initSpreadsheet();
  const env = makeWorkerEnv(rt);

  assert.equal(validateDestinationUrl('javascript:alert(1)'), null);
  assert.equal(validateDestinationUrl('https://user:pass@example.com/a'), null);
  assert.equal(validateDestinationUrl('https://example.com/ok\nHeader: bad'), null);
  assert.equal(validateDestinationUrl('https://example.com/ok?a=1#b'), 'https://example.com/ok?a=1#b');

  // Direct register attempt with credentials URL is rejected by GAS
  const badReg = rt.postJson({
    api_version: 1,
    action: 'register_message',
    extension_key: defaultSecrets().EXTENSION_KEY,
    request_id: 'req-bad-url',
    payload: {
      device_id: 'dev-1',
      sender_email: 'a@b.jp',
      recipient_email: 'c@d.jp',
      subject: 'Bad URL',
      urls: ['https://user:secret@example.com/'],
      preparation_hash: 'h1'
    }
  });
  assert.equal(badReg.ok, false);
  assert.equal(badReg.error_code, 'VALIDATION_ERROR');

  // Event targeting nonexistent message_id is rejected and creates no dummy message
  const ghostRes = await sendEventWithRetry(env, {
    schema_version: 1,
    event_id: 'ghost-1',
    event_type: 'open',
    message_id: 'nonexistent-msg-id',
    link_id: '',
    observed_at: new Date().toISOString(),
    user_agent: 'UA',
    is_suspected_automation: false,
    exclusion_reason: ''
  }, { fetchFn: makeGasFetchMock(rt), retryDelays: [1, 1] });
  assert.equal(ghostRes.ok, false);
  assert.equal(ghostRes.failure_class, 'MESSAGE_NOT_FOUND');
  assert.equal(ghostRes.attempts, 1); // Non-retryable stops immediately
  assert.equal(rt.mainSs.getSheetByName('Messages').getLastRow(), 1); // Header only
});

test('T13, T14, T15, T16: Metrics calculation (40.0% / 20.0%), empty N=0, manual confirmation, and un-exclude re-aggregation', async () => {
  const rt = createGasRuntime(defaultSecrets());
  rt.sandbox.initSpreadsheet();
  const env = makeWorkerEnv(rt);
  const fetchFn = makeGasFetchMock(rt);

  // T14: Empty data -> rates are null (UI displays '—')
  const emptyList = rt.sandbox.dashboardApi({
    action: 'list_messages',
    dashboard_key: defaultSecrets().DASHBOARD_KEY,
    payload: {}
  });
  assert.equal(emptyList.ok, true);
  assert.equal(emptyList.data.summary.confirmed_count, 0);
  assert.equal(emptyList.data.summary.estimated_open_rate, null);
  assert.equal(emptyList.data.summary.click_rate, null);

  // Unauthorized dashboard call returns no data
  const unauthDash = rt.sandbox.dashboardApi({
    action: 'list_messages',
    dashboard_key: 'wrong',
    payload: {}
  });
  assert.equal(unauthDash.ok, false);
  assert.equal(unauthDash.error_code, 'UNAUTHORIZED');
  assert.equal(unauthDash.data, undefined);

  // T13: Create 10 confirmed messages (4 opened, 2 clicked) + 1 send_unknown with an open event
  const msgIds = [];
  const clickUrls = [];
  const openUrls = [];
  for (let i = 0; i < 11; i++) {
    const reqId = 'req-m-' + i;
    const reg = rt.postJson({
      api_version: 1,
      action: 'register_message',
      extension_key: defaultSecrets().EXTENSION_KEY,
      request_id: reqId,
      payload: {
        device_id: 'dev-1',
        sender_email: 'info@lolipop.jp',
        recipient_email: `user${i}@example.com`,
        subject: `Subject ${i}`,
        urls: ['https://example.com/promo'],
        preparation_hash: `hash-${i}`
      }
    });
    const mid = reg.data.message_id;
    msgIds.push(mid);
    openUrls.push(reg.data.open_url);
    clickUrls.push(reg.data.links[0].tracking_url);

    rt.postJson({
      api_version: 1,
      action: 'mark_send_requested',
      extension_key: defaultSecrets().EXTENSION_KEY,
      request_id: reqId,
      payload: { message_id: mid, preparation_hash: `hash-${i}` }
    });

    if (i < 10) {
      rt.postJson({
        api_version: 1,
        action: 'confirm_sent',
        extension_key: defaultSecrets().EXTENSION_KEY,
        request_id: 'conf-' + i,
        payload: { message_id: mid, confirmation_source: 'gmail_ui' }
      });
    } else {
      rt.postJson({
        api_version: 1,
        action: 'mark_unknown',
        extension_key: defaultSecrets().EXTENSION_KEY,
        request_id: 'unk-' + i,
        payload: { message_id: mid, reason: 'toast not seen' }
      });
    }
  }

  // Trigger 4 opens (including 2 open requests on msg 0 -> still counts as 1 opened message!)
  for (const idx of [0, 0, 1, 2, 3]) {
    await handleRequest(new Request(openUrls[idx], { method: 'GET' }), env, null, { fetchFn });
  }
  // Trigger 2 clicks (including on msg 4 which had NO open -> tests open=0, click=1 independence!)
  for (const idx of [0, 4]) {
    await handleRequest(new Request(clickUrls[idx], { method: 'GET' }), env, null, { fetchFn });
  }
  // Trigger an open on send_unknown message #10 (must NOT be in N or O while unconfirmed)
  await handleRequest(new Request(openUrls[10], { method: 'GET' }), env, null, { fetchFn });

  const listRes = rt.sandbox.dashboardApi({
    action: 'list_messages',
    dashboard_key: defaultSecrets().DASHBOARD_KEY,
    payload: { page: 1, page_size: 50 }
  });
  assert.equal(listRes.ok, true);
  assert.equal(listRes.data.summary.confirmed_count, 10);
  assert.equal(listRes.data.summary.open_detected_count, 4);
  assert.equal(listRes.data.summary.estimated_open_rate, 40.0);
  assert.equal(listRes.data.summary.click_detected_count, 2);
  assert.equal(listRes.data.summary.click_rate, 20.0);

  // Verify message #4 shows '画像未検知・クリックあり'
  const msg4Row = listRes.data.items.find((x) => x.message_id === msgIds[4]);
  assert.equal(msg4Row.open_display_label, '画像未検知・クリックあり');

  // T15: Manually confirm message #10 -> N=11, O=5 (existing valid open event included!)
  const manualConfirm = rt.sandbox.dashboardApi({
    action: 'update_status',
    dashboard_key: defaultSecrets().DASHBOARD_KEY,
    payload: {
      message_id: msgIds[10],
      status: 'sent_confirmed',
      note: '送信済みフォルダで確認'
    }
  });
  assert.equal(manualConfirm.ok, true);

  const afterManual = rt.sandbox.dashboardApi({
    action: 'summary',
    dashboard_key: defaultSecrets().DASHBOARD_KEY,
    payload: {}
  });
  assert.equal(afterManual.data.summary.confirmed_count, 11);
  assert.equal(afterManual.data.summary.open_detected_count, 5);

  // Exclude msg #10 then un-exclude -> re-aggregates accurately
  rt.sandbox.dashboardApi({
    action: 'set_excluded',
    dashboard_key: defaultSecrets().DASHBOARD_KEY,
    payload: { message_id: msgIds[10], excluded: true, note: 'テスト除外' }
  });
  const afterExclude = rt.sandbox.dashboardApi({
    action: 'summary',
    dashboard_key: defaultSecrets().DASHBOARD_KEY,
    payload: {}
  });
  assert.equal(afterExclude.data.summary.confirmed_count, 10);
  assert.equal(afterExclude.data.summary.open_detected_count, 4);

  rt.sandbox.dashboardApi({
    action: 'set_excluded',
    dashboard_key: defaultSecrets().DASHBOARD_KEY,
    payload: { message_id: msgIds[10], excluded: false, note: '' }
  });
  const afterUnexclude = rt.sandbox.dashboardApi({
    action: 'summary',
    dashboard_key: defaultSecrets().DASHBOARD_KEY,
    payload: {}
  });
  assert.equal(afterUnexclude.data.summary.confirmed_count, 11);
  assert.equal(afterUnexclude.data.summary.open_detected_count, 5);
});

test('T17: Workers retries on transient GAS/lock errors up to 3 attempts and stops on permanent errors', async () => {
  const env = makeWorkerEnv(null);
  let calls = 0;
  const retryableThenOkFetch = async () => {
    calls++;
    if (calls < 3) {
      return new Response(JSON.stringify({ ok: false, error_code: 'LOCK_TIMEOUT', retryable: true }), { status: 200 });
    }
    return new Response(JSON.stringify({ ok: true, data: { duplicate: false } }), { status: 200 });
  };

  const eventPayload = {
    schema_version: 1,
    event_id: 'retry-evt-1',
    event_type: 'open',
    message_id: 'm1',
    link_id: '',
    observed_at: new Date().toISOString(),
    user_agent: 'UA',
    is_suspected_automation: false,
    exclusion_reason: ''
  };
  const res = await sendEventWithRetry(env, eventPayload, {
    fetchFn: retryableThenOkFetch,
    retryDelays: [5, 5]
  });
  assert.equal(res.ok, true);
  assert.equal(res.attempts, 3);
  assert.equal(calls, 3);
});

test('T18: Formula injection escaping in Sheets & safe DOM rendering in Dashboard.html', () => {
  const rt = createGasRuntime(defaultSecrets());
  rt.sandbox.initSpreadsheet();

  const dangerousSubject = '=HYPERLINK("http://evil.example","Click")';
  const dangerousUrl = 'https://example.com/?q=<script>alert(1)</script>';
  const reg = rt.postJson({
    api_version: 1,
    action: 'register_message',
    extension_key: defaultSecrets().EXTENSION_KEY,
    request_id: 'req-xss-1',
    payload: {
      device_id: 'dev-1',
      sender_email: 'a@b.jp',
      recipient_email: 'c@d.jp',
      subject: dangerousSubject,
      urls: [dangerousUrl],
      preparation_hash: 'h-xss'
    }
  });
  assert.equal(reg.ok, true);

  // Raw cell stored in sheet MUST be escaped (not starting with '=')
  const msgSheet = rt.mainSs.getSheetByName('Messages');
  const rawStoredSubject = msgSheet.getRange(2, 7, 1, 1).getValues()[0][0];
  assert.equal(rawStoredSubject.startsWith('='), false);
  assert.equal(rawStoredSubject, '_esc:' + dangerousSubject);

  // Reading back via DashboardApi returns exact original subject
  const list = rt.sandbox.dashboardApi({
    action: 'list_messages',
    dashboard_key: defaultSecrets().DASHBOARD_KEY,
    payload: {}
  });
  assert.equal(list.data.items[0].subject, dangerousSubject);

  // Verify Dashboard.html uses textContent and never innerHTML
  const dashHtml = fs.readFileSync(path.join(ROOT, 'gas', 'Dashboard.html'), 'utf8');
  assert.equal(dashHtml.includes('innerHTML'), false);
  assert.equal(dashHtml.includes('textContent'), true);
});

test('T19 & T20: Automation/prefetch exclusion, preparation-time event exclusion, expired token redirect, and key rotation', async () => {
  const rt = createGasRuntime(defaultSecrets());
  rt.sandbox.initSpreadsheet();
  const env = makeWorkerEnv(rt);
  const fetchFn = makeGasFetchMock(rt);

  const reg = rt.postJson({
    api_version: 1,
    action: 'register_message',
    extension_key: defaultSecrets().EXTENSION_KEY,
    request_id: 'req-t19',
    payload: {
      device_id: 'dev-1',
      sender_email: 'a@b.jp',
      recipient_email: 'c@d.jp',
      subject: 'T19 Test',
      urls: ['https://example.com/t19'],
      preparation_hash: 'h-19'
    }
  });
  const mid = reg.data.message_id;

  // Send open BEFORE mark_send_requested (simulating preparation-time access)
  await handleRequest(new Request(reg.data.open_url, { method: 'GET' }), env, null, { fetchFn });

  // Now mark_send_requested & confirm_sent
  await new Promise((r) => setTimeout(r, 10));
  rt.postJson({
    api_version: 1,
    action: 'mark_send_requested',
    extension_key: defaultSecrets().EXTENSION_KEY,
    request_id: 'req-t19',
    payload: { message_id: mid, preparation_hash: 'h-19' }
  });
  rt.postJson({
    api_version: 1,
    action: 'confirm_sent',
    extension_key: defaultSecrets().EXTENSION_KEY,
    request_id: 'conf-t19',
    payload: { message_id: mid, confirmation_source: 'gmail_ui' }
  });

  // Send prefetch / bot access after send
  await handleRequest(
    new Request(reg.data.open_url, {
      method: 'GET',
      headers: { 'Sec-Purpose': 'prefetch', 'User-Agent': 'Slackbot-LinkExpanding 1.0' }
    }),
    env,
    null,
    { fetchFn }
  );

  // Gmail image proxy UA should NOT be blanket-excluded as automation
  const gmailProxyAuto = detectAutomation(
    new Request(reg.data.open_url, {
      headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 5.1; rv:11.0) Gecko Firefox/11.0 (via ggpht.com GoogleImageProxy)' }
    })
  );
  assert.equal(gmailProxyAuto.isSuspectedAutomation, false);

  const detail = rt.sandbox.dashboardApi({
    action: 'message_detail',
    dashboard_key: defaultSecrets().DASHBOARD_KEY,
    payload: { message_id: mid, event_page: 1, event_page_size: 20 }
  });
  assert.equal(detail.ok, true);
  assert.equal(detail.data.counts.effective_event_count, 0);
  assert.equal(detail.data.counts.excluded_event_count, 2);
  assert.equal(detail.data.counts.automation_excluded_count, 1);

  // T20: Expired click token still 302 redirects, does NOT send event to GAS
  const expiredToken = rt.sandbox.buildClickTrackingUrl_(
    'https://tracker.example.workers.dev',
    '1',
    mid,
    reg.data.links[0].link_id,
    'https://example.com/t19',
    '2020-01-01T00:00:00.000Z',
    defaultSecrets().TRACKING_SIGN_KEY
  );
  let ingestCalled = false;
  const expiredRes = await handleRequest(
    new Request(expiredToken, { method: 'GET' }),
    env,
    null,
    { fetchFn: async () => { ingestCalled = true; return new Response('{}'); } }
  );
  assert.equal(expiredRes.status, 302);
  assert.equal(expiredRes.headers.get('Location'), 'https://example.com/t19');
  assert.equal(ingestCalled, false);

  // Key rotation test: old kv="0" token verified via TRACKING_OLD_SIGN_KEYS
  const oldSecret = 'old-tracking-sign-key-32bytes-0000';
  const rotatedToken = rt.sandbox.buildClickTrackingUrl_(
    'https://tracker.example.workers.dev',
    '0',
    mid,
    reg.data.links[0].link_id,
    'https://example.com/t19',
    '2030-01-01T00:00:00.000Z',
    oldSecret
  );
  const rotatedEnv = makeWorkerEnv(rt, {
    TRACKING_KEY_VERSION: '1',
    TRACKING_OLD_SIGN_KEYS: JSON.stringify({ '0': oldSecret })
  });
  const rotatedRes = await handleRequest(new Request(rotatedToken, { method: 'GET' }), rotatedEnv, null, { fetchFn });
  assert.equal(rotatedRes.status, 302);
});

test('Retention backup & cleanup removes >365-day data and preserves recent data', () => {
  const rt = createGasRuntime({ ...defaultSecrets(), RETENTION_DAYS: '365' });
  rt.sandbox.initSpreadsheet();

  const msgSheet = rt.mainSs.getSheetByName('Messages');
  const oldDate = new Date(Date.now() - 400 * 86400000).toISOString();
  const recentDate = new Date(Date.now() - 10 * 86400000).toISOString();

  msgSheet.getRange(2, 1, 2, 17).setValues([
    ['old-msg', 'r-old', 'd1', oldDate, 'a@b.jp', 'c@d.jp', 'Old', 'sent_confirmed', oldDate, oldDate, oldDate, 'gmail_ui', oldDate, false, '', oldDate, 'h1'],
    ['new-msg', 'r-new', 'd1', recentDate, 'a@b.jp', 'c@d.jp', 'New', 'sent_confirmed', recentDate, recentDate, recentDate, 'gmail_ui', recentDate, false, '', recentDate, 'h2']
  ]);

  const res = rt.sandbox.backupAndCleanupExpiredData();
  assert.equal(res.ok, true);
  assert.equal(res.deleted_messages, 1);
  assert.ok(res.backup_spreadsheet_id);
  assert.equal(msgSheet.getLastRow(), 2); // header + new-msg
  assert.equal(msgSheet.getRange(2, 1, 1, 1).getValues()[0][0], 'new-msg');
});

test('Extension helpers: GAS URL validation & DOM link/pixel injection preserve formatting', () => {
  assert.equal(isValidGasWebAppUrl('https://script.google.com/macros/s/AKfycb123456/exec'), true);
  assert.equal(isValidGasWebAppUrl('http://script.google.com/macros/s/AKfycb123456/exec'), false);
  assert.equal(isValidGasWebAppUrl('https://evil.example.com/macros/s/AKfycb123456/exec'), false);

  // Minimal DOM mock for extractUrlsFromBodyElement & applyTrackingToBodyElement
  function makeAnchor(href, htmlContent) {
    const attrs = new Map([['href', href]]);
    return {
      isConnected: true,
      innerHTML: htmlContent,
      getAttribute: (k) => attrs.get(k) ?? null,
      setAttribute: (k, v) => attrs.set(k, v)
    };
  }
  const a1 = makeAnchor('https://example.com/one?x=1', '<b>Bold Link</b>');
  const a2 = makeAnchor('mailto:test@example.com', 'Mail');
  const a3 = makeAnchor('#section1', 'Jump');
  const a4 = makeAnchor('https://example.com/one?x=1', '<img src="cid:logo">');
  const a5 = makeAnchor('https://tracker.example.workers.dev/c/already', 'Already');

  const appended = [];
  const bodyEl = {
    querySelectorAll: (sel) => {
      if (sel === 'a[href]') return [a1, a2, a3, a4, a5];
      if (sel === 'img[data-moc-pixel="1"]') return [];
      return [];
    },
    appendChild: (node) => appended.push(node)
  };
  const fakeDoc = {
    createElement: (tag) => {
      const attrs = new Map();
      return {
        tagName: tag.toUpperCase(),
        style: {},
        setAttribute: (k, v) => attrs.set(k, v),
        getAttribute: (k) => attrs.get(k)
      };
    }
  };

  const extracted = extContentHooks.extractUrlsFromBodyElement(bodyEl, 'https://tracker.example.workers.dev');
  assert.equal(extracted.ok, true);
  assert.deepEqual(extracted.uniqueUrls, ['https://example.com/one?x=1']);
  assert.equal(extracted.anchorRefs.length, 2); // a1 and a4

  const linkMap = new Map([['https://example.com/one?x=1', 'https://tracker.example.workers.dev/c/tok1']]);
  extContentHooks.applyTrackingToBodyElement(
    bodyEl,
    extracted.anchorRefs,
    linkMap,
    'https://tracker.example.workers.dev/o/open1.gif',
    fakeDoc
  );

  assert.equal(a1.getAttribute('href'), 'https://tracker.example.workers.dev/c/tok1');
  assert.equal(a1.innerHTML, '<b>Bold Link</b>');
  assert.equal(a4.getAttribute('href'), 'https://tracker.example.workers.dev/c/tok1');
  assert.equal(a4.innerHTML, '<img src="cid:logo">');
  assert.equal(a2.getAttribute('href'), 'mailto:test@example.com');
  assert.equal(appended.length, 1);
  assert.equal(appended[0].getAttribute('src'), 'https://tracker.example.workers.dev/o/open1.gif');
  assert.equal(appended[0].getAttribute('alt'), '');
});
