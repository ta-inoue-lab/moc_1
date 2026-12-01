/**
 * Cryptographic, Base64URL, constant-time comparison, and token helpers for GAS.
 */

function utf8Bytes_(str) {
  return Utilities.newBlob(String(str), 'text/plain; charset=utf-8').getBytes();
}

function bytesToUtf8_(bytes) {
  return Utilities.newBlob(bytes).getDataAsString('UTF-8');
}

function base64UrlEncodeBytes_(bytes) {
  return Utilities.base64EncodeWebSafe(bytes).replace(/=+$/, '');
}

function base64UrlEncodeUtf8_(str) {
  return base64UrlEncodeBytes_(utf8Bytes_(str));
}

function base64UrlDecodeToUtf8_(b64url) {
  if (typeof b64url !== 'string' || !/^[A-Za-z0-9_-]+$/.test(b64url)) {
    throw new Error('Invalid base64url string');
  }
  const bytes = Utilities.base64DecodeWebSafe(b64url);
  return bytesToUtf8_(bytes);
}

function constantTimeEqualsBytes_(aBytes, bBytes) {
  if (!aBytes || !bBytes || aBytes.length !== bBytes.length) {
    return false;
  }
  let diff = 0;
  for (let i = 0; i < aBytes.length; i++) {
    diff |= ((aBytes[i] & 0xff) ^ (bBytes[i] & 0xff));
  }
  return diff === 0;
}

function constantTimeEqualsString_(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length === 0 || b.length === 0) {
    return false;
  }
  return constantTimeEqualsBytes_(utf8Bytes_(a), utf8Bytes_(b));
}

function hmacSha256Base64Url_(secret, message) {
  const sigBytes = Utilities.computeHmacSha256Signature(utf8Bytes_(message), utf8Bytes_(secret));
  return base64UrlEncodeBytes_(sigBytes);
}

function verifyHmacSha256Base64Url_(secret, message, providedSigB64) {
  if (typeof secret !== 'string' || secret.length === 0) {
    return false;
  }
  if (typeof providedSigB64 !== 'string' || !/^[A-Za-z0-9_-]+$/.test(providedSigB64)) {
    return false;
  }
  const expectedSigB64 = hmacSha256Base64Url_(secret, message);
  return constantTimeEqualsBytes_(utf8Bytes_(expectedSigB64), utf8Bytes_(providedSigB64));
}

function sha256Hex_(input) {
  const digest = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, utf8Bytes_(input));
  let hex = '';
  for (let i = 0; i < digest.length; i++) {
    const v = digest[i] & 0xff;
    hex += (v < 16 ? '0' : '') + v.toString(16);
  }
  return hex;
}

function buildTrackingToken_(payloadObj, trackingSignKey) {
  const payloadB64 = base64UrlEncodeUtf8_(JSON.stringify(payloadObj));
  const sigB64 = hmacSha256Base64Url_(trackingSignKey, payloadB64);
  return payloadB64 + '.' + sigB64;
}

function buildOpenTrackingUrl_(workersBaseUrl, keyVersion, messageId, measurementUntilIso, trackingSignKey) {
  const payload = {
    v: 1,
    kv: String(keyVersion),
    p: 'open',
    mid: messageId,
    exp: measurementUntilIso
  };
  const token = buildTrackingToken_(payload, trackingSignKey);
  return workersBaseUrl + '/o/' + token + '.gif';
}

function buildClickTrackingUrl_(workersBaseUrl, keyVersion, messageId, linkId, destinationUrl, measurementUntilIso, trackingSignKey) {
  const payload = {
    v: 1,
    kv: String(keyVersion),
    p: 'click',
    mid: messageId,
    lid: linkId,
    exp: measurementUntilIso,
    u: destinationUrl
  };
  const token = buildTrackingToken_(payload, trackingSignKey);
  return workersBaseUrl + '/c/' + token;
}
