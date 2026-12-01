/**
 * Public entry points for Google Apps Script Web App and manual setup.
 *
 * Public functions (invocable externally or via google.script.run):
 * - doGet(e)
 * - doPost(e)
 * - dashboardApi(request)
 * - initSpreadsheet()
 * - createDailyCleanupTrigger()
 * - backupAndCleanupExpiredData()
 */

function doGet(e) {
  return HtmlService
    .createHtmlOutputFromFile('Dashboard')
    .setTitle('メール開封・リンククリック計測ダッシュボード')
    .setXFrameOptionsMode(HtmlService.XFrameOptionsMode.DEFAULT);
}

function doPost(e) {
  try {
    if (!e || !e.postData || typeof e.postData.contents !== 'string') {
      return jsonResponse_(apiError_('BAD_REQUEST', 'Missing POST body', false));
    }

    const rawBody = e.postData.contents;
    if (utf8Bytes_(rawBody).length > CONFIG_CONSTANTS_.MAX_PAYLOAD_BYTES) {
      return jsonResponse_(apiError_('PAYLOAD_TOO_LARGE', 'Request body exceeds 256KB limit', false));
    }

    let req;
    try {
      req = JSON.parse(rawBody);
    } catch (parseErr) {
      return jsonResponse_(apiError_('BAD_REQUEST', 'Invalid JSON body', false));
    }

    if (!req || typeof req !== 'object' || Array.isArray(req)) {
      return jsonResponse_(apiError_('BAD_REQUEST', 'JSON body must be an object', false));
    }

    // Route Workers signed event ingestion vs Chrome Extension API
    if (req.payload_b64 !== undefined && req.signature !== undefined && (req.action === undefined || req.action === 'ingest_event')) {
      return jsonResponse_(handleIngestEventRequest_(req));
    }

    return jsonResponse_(handleExtensionApiRequest_(req));
  } catch (err) {
    console.error('doPost internal error: ' + (err && err.message ? err.message : String(err)));
    return jsonResponse_(apiError_('INTERNAL_ERROR', 'Internal server error', true));
  }
}

function dashboardApi(request) {
  try {
    return handleDashboardRequest_(request);
  } catch (err) {
    console.error('dashboardApi internal error: ' + (err && err.message ? err.message : String(err)));
    return apiError_('INTERNAL_ERROR', 'ダッシュボード処理中にエラーが発生しました', true);
  }
}

function initSpreadsheet() {
  return initSpreadsheetInternal_();
}

function createDailyCleanupTrigger() {
  return createDailyCleanupTriggerInternal_();
}

function backupAndCleanupExpiredData() {
  return backupAndCleanupExpiredDataInternal_();
}
