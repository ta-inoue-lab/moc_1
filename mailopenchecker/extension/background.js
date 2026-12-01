/**
 * Chrome Extension Service Worker (Manifest V3)
 *
 * Security boundaries (Spec Section 4.1, 10.1):
 * - Secrets (extension_key) and gas_url are stored in chrome.storage.local only.
 * - Content scripts on mail.google.com cannot read extension_key or gas_url directly.
 * - All GAS API calls go through this service worker.
 */

const API_VERSION = 1;
const STORAGE_KEYS = {
  GAS_URL: 'moc_gas_url',
  EXTENSION_KEY: 'moc_extension_key',
  DEVICE_ID: 'moc_device_id',
  WORKERS_BASE_URL: 'moc_workers_base_url'
};

const VALID_GAS_URL_RE = /^https:\/\/script\.google\.com\/(?:a\/[^\/]+\/)?macros\/s\/[A-Za-z0-9_-]+\/exec$/;

const ALLOWED_CONTENT_ACTIONS = new Set([
  'register_message',
  'mark_send_requested',
  'confirm_sent',
  'mark_unknown',
  'cancel_message'
]);

export function isValidGasWebAppUrl(url) {
  if (typeof url !== 'string') return false;
  const trimmed = url.trim();
  return VALID_GAS_URL_RE.test(trimmed);
}

async function getOrCreateDeviceId() {
  const data = await chrome.storage.local.get([STORAGE_KEYS.DEVICE_ID]);
  if (data[STORAGE_KEYS.DEVICE_ID]) {
    return data[STORAGE_KEYS.DEVICE_ID];
  }
  const newId = crypto.randomUUID();
  await chrome.storage.local.set({ [STORAGE_KEYS.DEVICE_ID]: newId });
  return newId;
}

async function getStoredConfig() {
  const data = await chrome.storage.local.get([
    STORAGE_KEYS.GAS_URL,
    STORAGE_KEYS.EXTENSION_KEY,
    STORAGE_KEYS.DEVICE_ID,
    STORAGE_KEYS.WORKERS_BASE_URL
  ]);
  const deviceId = data[STORAGE_KEYS.DEVICE_ID] || await getOrCreateDeviceId();
  return {
    gasUrl: data[STORAGE_KEYS.GAS_URL] || '',
    extensionKey: data[STORAGE_KEYS.EXTENSION_KEY] || '',
    deviceId,
    workersBaseUrl: data[STORAGE_KEYS.WORKERS_BASE_URL] || ''
  };
}

async function postToGas(gasUrl, extensionKey, action, requestId, payload) {
  if (!isValidGasWebAppUrl(gasUrl)) {
    return {
      ok: false,
      error_code: 'INVALID_GAS_URL',
      message: 'GAS WebアプリURLが未設定または不正です。拡張の設定画面で確認してください。'
    };
  }
  if (!extensionKey) {
    return {
      ok: false,
      error_code: 'MISSING_EXTENSION_KEY',
      message: '拡張用キーが未設定です。拡張の設定画面で設定してください。'
    };
  }

  const body = JSON.stringify({
    api_version: API_VERSION,
    action,
    extension_key: extensionKey,
    request_id: requestId || crypto.randomUUID(),
    payload: payload || {}
  });

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 15000);

  try {
    const res = await fetch(gasUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'text/plain;charset=UTF-8'
      },
      body,
      redirect: 'follow',
      signal: controller.signal
    });
    clearTimeout(timeout);

    if (!res.ok) {
      return {
        ok: false,
        error_code: `HTTP_${res.status}`,
        message: `GAS通信エラー (HTTP ${res.status})`
      };
    }

    let json;
    try {
      json = await res.json();
    } catch {
      return {
        ok: false,
        error_code: 'INVALID_JSON',
        message: 'GASから有効なJSON応答が得られませんでした（公開設定「全員(匿名含む)」を確認してください）'
      };
    }

    if (!json || typeof json !== 'object' || json.ok !== true) {
      return {
        ok: false,
        error_code: (json && json.error_code) || 'GAS_ERROR',
        message: (json && json.message) || 'GAS側でエラーが発生しました',
        retryable: Boolean(json && json.retryable)
      };
    }

    return {
      ok: true,
      api_version: json.api_version,
      data: json.data
    };
  } catch (err) {
    clearTimeout(timeout);
    const isTimeout = err && err.name === 'AbortError';
    return {
      ok: false,
      error_code: isTimeout ? 'TIMEOUT' : 'NETWORK_ERROR',
      message: isTimeout ? 'GASへの接続がタイムアウトしました' : 'GASへのネットワーク通信に失敗しました',
      retryable: true
    };
  }
}

function isExtensionPageSender(sender) {
  return Boolean(
    sender &&
    sender.id === chrome.runtime.id &&
    typeof sender.url === 'string' &&
    sender.url.startsWith(`chrome-extension://${chrome.runtime.id}/`)
  );
}

function isGmailContentSender(sender) {
  return Boolean(
    sender &&
    sender.id === chrome.runtime.id &&
    sender.tab &&
    typeof sender.url === 'string' &&
    sender.url.startsWith('https://mail.google.com/')
  );
}

if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.onMessage) {
  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  (async () => {
    if (!message || typeof message !== 'object') {
      sendResponse({ ok: false, error_code: 'BAD_REQUEST', message: 'Invalid message' });
      return;
    }

    // 1. Options page requests
    if (message.type === 'GET_OPTIONS_CONFIG') {
      if (!isExtensionPageSender(sender)) {
        sendResponse({ ok: false, error_code: 'FORBIDDEN', message: 'Unauthorized sender' });
        return;
      }
      const cfg = await getStoredConfig();
      sendResponse({
        ok: true,
        data: {
          gas_url: cfg.gasUrl,
          has_extension_key: Boolean(cfg.extensionKey),
          workers_base_url: cfg.workersBaseUrl,
          device_id: cfg.deviceId
        }
      });
      return;
    }

    if (message.type === 'SAVE_AND_TEST_CONFIG') {
      if (!isExtensionPageSender(sender)) {
        sendResponse({ ok: false, error_code: 'FORBIDDEN', message: 'Unauthorized sender' });
        return;
      }
      const gasUrl = String(message.gas_url || '').trim();
      const rawKey = String(message.extension_key || '').trim();

      if (!isValidGasWebAppUrl(gasUrl)) {
        sendResponse({
          ok: false,
          error_code: 'INVALID_GAS_URL',
          message: 'GAS URLは https://script.google.com/macros/s/.../exec 形式のHTTPS URLを指定してください。'
        });
        return;
      }

      const existing = await getStoredConfig();
      const extensionKey = rawKey || existing.extensionKey;
      if (!extensionKey) {
        sendResponse({
          ok: false,
          error_code: 'MISSING_EXTENSION_KEY',
          message: '拡張用キーを入力してください。'
        });
        return;
      }

      const healthRes = await postToGas(gasUrl, extensionKey, 'health', crypto.randomUUID(), {});
      if (!healthRes.ok) {
        sendResponse(healthRes);
        return;
      }

      const workersBaseUrl = String((healthRes.data && healthRes.data.workers_base_url) || '').replace(/\/+$/, '');
      await chrome.storage.local.set({
        [STORAGE_KEYS.GAS_URL]: gasUrl,
        [STORAGE_KEYS.EXTENSION_KEY]: extensionKey,
        [STORAGE_KEYS.WORKERS_BASE_URL]: workersBaseUrl
      });

      sendResponse({
        ok: true,
        data: healthRes.data
      });
      return;
    }

    // 2. Gmail content script requests
    if (!isGmailContentSender(sender)) {
      sendResponse({ ok: false, error_code: 'FORBIDDEN', message: 'Unauthorized sender' });
      return;
    }

    if (message.type === 'GET_PUBLIC_STATUS') {
      const cfg = await getStoredConfig();
      sendResponse({
        ok: true,
        data: {
          configured: isValidGasWebAppUrl(cfg.gasUrl) && Boolean(cfg.extensionKey),
          workers_base_url: cfg.workersBaseUrl
        }
      });
      return;
    }

    if (message.type === 'GAS_CALL') {
      const action = String(message.action || '');
      if (!ALLOWED_CONTENT_ACTIONS.has(action)) {
        sendResponse({ ok: false, error_code: 'FORBIDDEN_ACTION', message: 'Disallowed action' });
        return;
      }

      const cfg = await getStoredConfig();
      const payload = Object.assign({}, message.payload || {});
      if (action === 'register_message') {
        payload.device_id = cfg.deviceId;
      }

      const res = await postToGas(cfg.gasUrl, cfg.extensionKey, action, message.request_id, payload);
      sendResponse(res);
      return;
    }

    sendResponse({ ok: false, error_code: 'UNKNOWN_MESSAGE', message: 'Unknown message type' });
  })();

  return true; // keep message channel open for async sendResponse
  });
}
