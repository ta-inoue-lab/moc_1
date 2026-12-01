/**
 * Cloudflare Worker: Mail Open & Link Click Tracker
 *
 * Responsibilities (Spec Section 3, 6, 7, 10.2, 11, 12, 13):
 * - GET /o/{token}.gif : Verify signed open token, return 1x1 transparent GIF,
 *                        asynchronously notify GAS via ctx.waitUntil.
 * - GET /c/{token}     : Verify signed click token & safe destination URL,
 *                        asynchronously notify GAS via ctx.waitUntil, return 302 redirect.
 * - HEAD requests      : Return headers without body and do NOT record events.
 * - No persistent DB/KV, no secrets/PII/full tokens in logs.
 */

export const AUTOMATION_RULE_VERSION = '2026-12-01.1';
export const MAX_USER_AGENT_LENGTH = 256;
export const MAX_DESTINATION_URL_LENGTH = 2048;
export const MAX_TOKEN_LENGTH = 8192;
export const INGEST_TIMEOUT_MS = 5000;
export const RETRY_DELAYS_MS = [1000, 3000]; // Total 3 attempts: initial, +1s, +3s

// Valid 43-byte 1x1 transparent GIF89a
export const TRANSPARENT_GIF_BYTES = new Uint8Array([
  0x47, 0x49, 0x46, 0x38, 0x39, 0x61, // GIF89a
  0x01, 0x00, 0x01, 0x00,             // 1x1
  0x80, 0x00, 0x00,                   // GCT flag, 2 colors
  0xff, 0xff, 0xff,                   // Color 0: white
  0x00, 0x00, 0x00,                   // Color 1: black
  0x21, 0xf9, 0x04, 0x01, 0x00, 0x00, 0x00, 0x00, // GCE: transparent index 0
  0x2c, 0x00, 0x00, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00, // Image descriptor
  0x02, 0x02, 0x44, 0x01, 0x00,       // Image data
  0x3b                                // Trailer
]);

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

const KNOWN_AUTOMATION_UA_PATTERNS = [
  { name: 'slackbot', re: /Slackbot/i },
  { name: 'twitterbot', re: /Twitterbot/i },
  { name: 'facebookexternalhit', re: /facebookexternalhit|Facebot/i },
  { name: 'discordbot', re: /Discordbot/i },
  { name: 'linkedinbot', re: /LinkedInBot/i },
  { name: 'whatsapp', re: /WhatsApp/i },
  { name: 'skype_preview', re: /SkypeUriPreview/i },
  { name: 'telegrambot', re: /TelegramBot/i },
  { name: 'search_crawler', re: /\b(Googlebot|bingbot|Baiduspider|YandexBot|DuckDuckBot|Applebot)\b/i },
  { name: 'security_scanner', re: /\b(Barracuda|Proofpoint|Mimecast|Symantec|urlscan)\b/i },
  { name: 'headless_or_cli', re: /(HeadlessChrome|PhantomJS|python-requests|curl\/|Wget\/|Go-http-client|axios\/|node-fetch)/i }
];

export function base64UrlEncode(bytes) {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function base64UrlDecode(str) {
  if (typeof str !== 'string' || !/^[A-Za-z0-9_-]+$/.test(str)) {
    throw new Error('Invalid base64url characters');
  }
  let padded = str.replace(/-/g, '+').replace(/_/g, '/');
  const rem = padded.length % 4;
  if (rem === 2) padded += '==';
  else if (rem === 3) padded += '=';
  else if (rem === 1) throw new Error('Invalid base64url length');

  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

async function importHmacKey(secret, usages) {
  return crypto.subtle.importKey(
    'raw',
    textEncoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    usages
  );
}

export async function signHmacBase64Url(secret, message) {
  const key = await importHmacKey(secret, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, textEncoder.encode(message));
  return base64UrlEncode(new Uint8Array(sig));
}

export async function verifyHmacBase64Url(secret, message, sigB64) {
  let sigBytes;
  try {
    sigBytes = base64UrlDecode(sigB64);
  } catch {
    return false;
  }
  const key = await importHmacKey(secret, ['verify']);
  return crypto.subtle.verify('HMAC', key, sigBytes, textEncoder.encode(message));
}

function resolveSigningSecret(env, keyVersion) {
  const activeVersion = String(env.TRACKING_KEY_VERSION || '1');
  if (keyVersion === activeVersion && typeof env.TRACKING_SIGN_KEY === 'string' && env.TRACKING_SIGN_KEY.length > 0) {
    return env.TRACKING_SIGN_KEY;
  }
  if (typeof env.TRACKING_OLD_SIGN_KEYS === 'string' && env.TRACKING_OLD_SIGN_KEYS.trim().length > 0) {
    try {
      const oldMap = JSON.parse(env.TRACKING_OLD_SIGN_KEYS);
      if (oldMap && typeof oldMap === 'object' && typeof oldMap[keyVersion] === 'string' && oldMap[keyVersion].length > 0) {
        return oldMap[keyVersion];
      }
    } catch {
      return null;
    }
  }
  return null;
}

export function validateDestinationUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || rawUrl.length === 0 || rawUrl.length > MAX_DESTINATION_URL_LENGTH) {
    return null;
  }
  if (/[\x00-\x1f\x7f]/.test(rawUrl)) {
    return null;
  }
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return null;
  }
  const protocol = parsed.protocol.toLowerCase();
  if (protocol !== 'http:' && protocol !== 'https:') {
    return null;
  }
  if (parsed.username !== '' || parsed.password !== '') {
    return null;
  }
  return parsed.toString();
}

export async function verifyTrackingToken(token, expectedPurpose, env) {
  if (typeof token !== 'string' || token.length === 0 || token.length > MAX_TOKEN_LENGTH) {
    return { valid: false, reason: 'invalid_token_length' };
  }
  const parts = token.split('.');
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    return { valid: false, reason: 'invalid_token_format' };
  }
  const [payloadB64, sigB64] = parts;
  if (!/^[A-Za-z0-9_-]+$/.test(payloadB64) || !/^[A-Za-z0-9_-]+$/.test(sigB64)) {
    return { valid: false, reason: 'invalid_token_chars' };
  }

  let payload;
  try {
    const payloadBytes = base64UrlDecode(payloadB64);
    payload = JSON.parse(textDecoder.decode(payloadBytes));
  } catch {
    return { valid: false, reason: 'invalid_payload_json' };
  }

  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return { valid: false, reason: 'invalid_payload_type' };
  }
  if (payload.v !== 1) {
    return { valid: false, reason: 'unsupported_version' };
  }
  if (typeof payload.kv !== 'string' || payload.kv.length === 0 || payload.kv.length > 32) {
    return { valid: false, reason: 'invalid_key_version' };
  }
  if (payload.p !== expectedPurpose) {
    return { valid: false, reason: 'purpose_mismatch' };
  }
  if (typeof payload.mid !== 'string' || payload.mid.length === 0 || payload.mid.length > 128) {
    return { valid: false, reason: 'invalid_message_id' };
  }

  const secret = resolveSigningSecret(env, payload.kv);
  if (!secret) {
    return { valid: false, reason: 'unknown_key_version' };
  }

  const sigOk = await verifyHmacBase64Url(secret, payloadB64, sigB64);
  if (!sigOk) {
    return { valid: false, reason: 'invalid_signature' };
  }

  const expMs = typeof payload.exp === 'string' ? Date.parse(payload.exp) : NaN;
  if (Number.isNaN(expMs)) {
    return { valid: false, reason: 'invalid_expiry' };
  }

  if (expectedPurpose === 'click') {
    if (typeof payload.lid !== 'string' || payload.lid.length === 0 || payload.lid.length > 128) {
      return { valid: false, reason: 'invalid_link_id' };
    }
    const safeDestination = validateDestinationUrl(payload.u);
    if (!safeDestination) {
      return { valid: false, reason: 'unsafe_destination_url' };
    }
    return {
      valid: true,
      payload,
      safeDestination,
      expired: Date.now() > expMs
    };
  }

  return {
    valid: true,
    payload,
    expired: Date.now() > expMs
  };
}

export function detectAutomation(request) {
  const headers = request.headers;
  const purpose = (
    headers.get('sec-purpose') ||
    headers.get('purpose') ||
    headers.get('x-purpose') ||
    ''
  ).toLowerCase();
  const xMoz = (headers.get('x-moz') || '').toLowerCase();

  if (
    purpose.includes('prefetch') ||
    purpose.includes('prerender') ||
    purpose.includes('preview') ||
    xMoz.includes('prefetch')
  ) {
    return {
      isSuspectedAutomation: true,
      exclusionReason: `auto:${AUTOMATION_RULE_VERSION}:prefetch_header`
    };
  }

  const rawUa = headers.get('user-agent') || '';
  const ua = rawUa.slice(0, MAX_USER_AGENT_LENGTH);

  for (const pattern of KNOWN_AUTOMATION_UA_PATTERNS) {
    if (pattern.re.test(ua)) {
      return {
        isSuspectedAutomation: true,
        exclusionReason: `auto:${AUTOMATION_RULE_VERSION}:ua_${pattern.name}`
      };
    }
  }

  return {
    isSuspectedAutomation: false,
    exclusionReason: ''
  };
}

function buildEventPayload(eventType, messageId, linkId, request, observedAtIso) {
  const rawUa = request.headers.get('user-agent') || '';
  const ua = rawUa.slice(0, MAX_USER_AGENT_LENGTH);
  const auto = detectAutomation(request);
  return {
    schema_version: 1,
    event_id: crypto.randomUUID(),
    event_type: eventType,
    message_id: messageId,
    link_id: linkId || '',
    observed_at: observedAtIso,
    user_agent: ua,
    is_suspected_automation: auto.isSuspectedAutomation,
    automation_rule_version: AUTOMATION_RULE_VERSION,
    exclusion_reason: auto.exclusionReason
  };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function buildSignedIngestBody(env, eventPayload) {
  const version = 1;
  const sentAt = new Date().toISOString();
  const nonce = crypto.randomUUID();
  const payloadB64 = base64UrlEncode(textEncoder.encode(JSON.stringify(eventPayload)));
  const signingInput = `${version}\n${sentAt}\n${nonce}\n${payloadB64}`;
  const signature = await signHmacBase64Url(env.INGEST_HMAC_KEY, signingInput);
  return JSON.stringify({
    action: 'ingest_event',
    version,
    sent_at: sentAt,
    nonce,
    payload_b64: payloadB64,
    signature
  });
}

function logOperationalError(eventPayload, failureClass, attempts) {
  // Never log secrets, full tokens, recipient, subject, destination URL, or IP.
  console.error(JSON.stringify({
    level: 'error',
    component: 'workers_ingest',
    event_id: eventPayload.event_id,
    event_type: eventPayload.event_type,
    failure_class: failureClass,
    attempts
  }));
}

export async function sendEventWithRetry(env, eventPayload, options = {}) {
  const fetchFn = options.fetchFn || fetch;
  const retryDelays = options.retryDelays || RETRY_DELAYS_MS;
  const timeoutMs = options.timeoutMs || INGEST_TIMEOUT_MS;

  if (!env.GAS_WEBAPP_URL || !env.INGEST_HMAC_KEY) {
    logOperationalError(eventPayload, 'missing_worker_config', 0);
    return { ok: false, failure_class: 'missing_worker_config', attempts: 0 };
  }

  const maxAttempts = 1 + retryDelays.length;
  let lastFailureClass = 'unknown_error';

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const body = await buildSignedIngestBody(env, eventPayload);
      const response = await fetchFn(env.GAS_WEBAPP_URL, {
        method: 'POST',
        headers: {
          'Content-Type': 'text/plain;charset=UTF-8'
        },
        body,
        redirect: 'follow',
        signal: controller.signal
      });
      clearTimeout(timer);

      if (!response.ok) {
        lastFailureClass = `http_${response.status}`;
        // 4xx (other than 429/408) is generally non-retryable, 5xx/429 is retryable
        if (response.status >= 400 && response.status < 500 && response.status !== 408 && response.status !== 429) {
          logOperationalError(eventPayload, lastFailureClass, attempt);
          return { ok: false, failure_class: lastFailureClass, attempts: attempt };
        }
      } else {
        let json;
        try {
          json = await response.json();
        } catch {
          lastFailureClass = 'invalid_gas_json';
          json = null;
        }

        if (json && json.ok === true) {
          return {
            ok: true,
            attempts: attempt,
            duplicate: Boolean((json.data && json.data.duplicate) || json.duplicate)
          };
        }

        const errorCode = (json && json.error_code) ? String(json.error_code) : 'gas_error';
        lastFailureClass = errorCode;

        if (json && json.retryable === false) {
          logOperationalError(eventPayload, lastFailureClass, attempt);
          return { ok: false, failure_class: lastFailureClass, attempts: attempt };
        }
      }
    } catch (err) {
      clearTimeout(timer);
      lastFailureClass = (err && err.name === 'AbortError') ? 'timeout' : 'network_error';
    }

    if (attempt <= retryDelays.length) {
      await sleep(retryDelays[attempt - 1]);
    }
  }

  logOperationalError(eventPayload, lastFailureClass, maxAttempts);
  return { ok: false, failure_class: lastFailureClass, attempts: maxAttempts };
}

function gifResponse(isHead) {
  return new Response(isHead ? null : TRANSPARENT_GIF_BYTES, {
    status: 200,
    headers: {
      'Content-Type': 'image/gif',
      'Cache-Control': 'no-store, max-age=0',
      'Pragma': 'no-cache',
      'X-Content-Type-Options': 'nosniff'
    }
  });
}

function badClickResponse(isHead) {
  return new Response(isHead ? null : 'Invalid tracking link', {
    status: 400,
    headers: {
      'Content-Type': 'text/plain; charset=UTF-8',
      'Cache-Control': 'no-store, max-age=0',
      'X-Content-Type-Options': 'nosniff'
    }
  });
}

export async function handleRequest(request, env, ctx, options = {}) {
  const method = request.method.toUpperCase();
  if (method !== 'GET' && method !== 'HEAD') {
    return new Response('Method Not Allowed', {
      status: 405,
      headers: {
        'Allow': 'GET, HEAD',
        'Cache-Control': 'no-store, max-age=0'
      }
    });
  }

  const isHead = method === 'HEAD';
  let url;
  try {
    url = new URL(request.url);
  } catch {
    return new Response('Bad Request', { status: 400 });
  }

  const path = url.pathname;

  // 1. Open tracking pixel: GET /o/{token}.gif
  const openMatch = /^\/o\/([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)\.gif$/.exec(path);
  if (openMatch || path.startsWith('/o/')) {
    if (!openMatch || isHead) {
      // Spec Section 6: Invalid format/signature still returns transparent GIF without saving event;
      // HEAD returns empty body without saving event.
      return gifResponse(isHead);
    }

    const token = openMatch[1];
    const verified = await verifyTrackingToken(token, 'open', env);
    if (verified.valid && !verified.expired) {
      const eventPayload = buildEventPayload(
        'open',
        verified.payload.mid,
        '',
        request,
        new Date().toISOString()
      );
      const task = sendEventWithRetry(env, eventPayload, options);
      if (ctx && typeof ctx.waitUntil === 'function') {
        ctx.waitUntil(task);
      } else {
        await task;
      }
    }
    return gifResponse(false);
  }

  // 2. Click tracking redirect: GET /c/{token}
  const clickMatch = /^\/c\/([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/.exec(path);
  if (clickMatch || path.startsWith('/c/')) {
    if (!clickMatch) {
      return badClickResponse(isHead);
    }

    const token = clickMatch[1];
    const verified = await verifyTrackingToken(token, 'click', env);
    if (!verified.valid) {
      return badClickResponse(isHead);
    }

    if (!isHead && !verified.expired) {
      const eventPayload = buildEventPayload(
        'click',
        verified.payload.mid,
        verified.payload.lid,
        request,
        new Date().toISOString()
      );
      const task = sendEventWithRetry(env, eventPayload, options);
      if (ctx && typeof ctx.waitUntil === 'function') {
        ctx.waitUntil(task);
      } else {
        await task;
      }
    }

    return new Response(null, {
      status: 302,
      headers: {
        'Location': verified.safeDestination,
        'Cache-Control': 'no-store, max-age=0',
        'Referrer-Policy': 'no-referrer'
      }
    });
  }

  return new Response('Not Found', {
    status: 404,
    headers: {
      'Cache-Control': 'no-store, max-age=0'
    }
  });
}

export default {
  async fetch(request, env, ctx) {
    return handleRequest(request, env, ctx);
  }
};
