/**
 * Configuration, constants, ScriptProperties accessors, and cache epoch helpers.
 * All helper functions end with '_' so they cannot be invoked via google.script.run.
 */

const CONFIG_CONSTANTS_ = {
  API_VERSION: 1,
  SCHEMA_VERSION: 1,
  DEFAULT_KEY_VERSION: '1',
  DEFAULT_MEASUREMENT_DAYS: 180,
  DEFAULT_RETENTION_DAYS: 365,
  MAX_SUBJECT_LENGTH: 500,
  MAX_EMAIL_LENGTH: 254,
  MAX_LINKS_PER_MESSAGE: 100,
  MAX_URL_LENGTH: 2048,
  MAX_TRACKING_URL_LENGTH: 4096,
  MAX_PAYLOAD_BYTES: 262144, // 256 KB
  MAX_USER_AGENT_LENGTH: 256,
  MAX_NOTE_LENGTH: 500,
  MAX_REASON_LENGTH: 200,
  MAX_DEVICE_ID_LENGTH: 128,
  MAX_REQUEST_ID_LENGTH: 128,
  INGEST_CLOCK_SKEW_MS: 5 * 60 * 1000, // 5 minutes
  DASHBOARD_CACHE_TTL_SEC: 60,
  JST_OFFSET_MS: 9 * 60 * 60 * 1000,
  SHEET_NAMES: {
    MESSAGES: 'Messages',
    LINKS: 'Links',
    EVENTS: 'Events'
  },
  STATUSES: {
    INITIALIZING: 'initializing',
    PREPARED: 'prepared',
    SEND_REQUESTED: 'send_requested',
    SENT_CONFIRMED: 'sent_confirmed',
    SEND_UNKNOWN: 'send_unknown',
    CANCELLED: 'cancelled'
  }
};

function getScriptProp_(key, defaultValue) {
  const props = PropertiesService.getScriptProperties();
  const val = props.getProperty(key);
  if (val === null || val === undefined || val === '') {
    return defaultValue !== undefined ? defaultValue : '';
  }
  return val;
}

function getSystemHealthConfig_() {
  const spreadsheetId = getScriptProp_('SPREADSHEET_ID');
  const extensionKey = getScriptProp_('EXTENSION_KEY');
  const dashboardKey = getScriptProp_('DASHBOARD_KEY');
  const ingestHmacKey = getScriptProp_('INGEST_HMAC_KEY');
  const trackingSignKey = getScriptProp_('TRACKING_SIGN_KEY');
  const workersBaseUrl = getScriptProp_('WORKERS_BASE_URL').replace(/\/+$/, '');
  const trackingKeyVersion = getScriptProp_('TRACKING_KEY_VERSION', CONFIG_CONSTANTS_.DEFAULT_KEY_VERSION);
  const measurementDaysRaw = Number(getScriptProp_('MEASUREMENT_DAYS', String(CONFIG_CONSTANTS_.DEFAULT_MEASUREMENT_DAYS)));
  const retentionDaysRaw = Number(getScriptProp_('RETENTION_DAYS', String(CONFIG_CONSTANTS_.DEFAULT_RETENTION_DAYS)));

  const missing = [];
  if (!spreadsheetId) missing.push('SPREADSHEET_ID');
  if (!extensionKey) missing.push('EXTENSION_KEY');
  if (!dashboardKey) missing.push('DASHBOARD_KEY');
  if (!ingestHmacKey) missing.push('INGEST_HMAC_KEY');
  if (!trackingSignKey) missing.push('TRACKING_SIGN_KEY');
  if (!workersBaseUrl) missing.push('WORKERS_BASE_URL');

  return {
    spreadsheetId: spreadsheetId,
    extensionKey: extensionKey,
    dashboardKey: dashboardKey,
    ingestHmacKey: ingestHmacKey,
    trackingSignKey: trackingSignKey,
    workersBaseUrl: workersBaseUrl,
    trackingKeyVersion: trackingKeyVersion,
    measurementDays: Number.isFinite(measurementDaysRaw) && measurementDaysRaw > 0 ? Math.floor(measurementDaysRaw) : CONFIG_CONSTANTS_.DEFAULT_MEASUREMENT_DAYS,
    retentionDays: Number.isFinite(retentionDaysRaw) && retentionDaysRaw > 0 ? Math.floor(retentionDaysRaw) : CONFIG_CONSTANTS_.DEFAULT_RETENTION_DAYS,
    missing: missing
  };
}

function getCacheEpoch_() {
  const cache = CacheService.getScriptCache();
  let epoch = cache.get('moc_cache_epoch');
  if (!epoch) {
    epoch = String(Date.now());
    cache.put('moc_cache_epoch', epoch, 21600);
  }
  return epoch;
}

function bumpCacheEpoch_() {
  const cache = CacheService.getScriptCache();
  cache.put('moc_cache_epoch', String(Date.now()) + '_' + Math.floor(Math.random() * 100000), 21600);
}

function jsonResponse_(obj) {
  return ContentService
    .createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

function apiOk_(data) {
  return {
    ok: true,
    api_version: CONFIG_CONSTANTS_.API_VERSION,
    data: data || {}
  };
}

function apiError_(errorCode, message, retryable) {
  return {
    ok: false,
    api_version: CONFIG_CONSTANTS_.API_VERSION,
    error_code: errorCode,
    message: message,
    retryable: Boolean(retryable)
  };
}
