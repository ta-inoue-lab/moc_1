/**
 * Workers -> GAS signed event ingestion handler (Section 9.3, 10.2, 12, 13).
 */

function handleIngestEventRequest_(req) {
  if (!req || typeof req !== 'object') {
    return apiError_('BAD_REQUEST', 'Invalid JSON body', false);
  }
  if (req.version !== 1) {
    return apiError_('UNSUPPORTED_VERSION', 'Unsupported ingest version', false);
  }

  const sentAtStr = String(req.sent_at || '');
  const nonce = String(req.nonce || '');
  const payloadB64 = String(req.payload_b64 || '');
  const signature = String(req.signature || '');

  if (!sentAtStr || !nonce || nonce.length > 128 || !payloadB64 || !signature) {
    return apiError_('BAD_REQUEST', 'Missing required signed envelope fields', false);
  }

  const sentAtMs = Date.parse(sentAtStr);
  if (Number.isNaN(sentAtMs)) {
    return apiError_('BAD_REQUEST', 'Invalid sent_at timestamp', false);
  }
  if (Math.abs(Date.now() - sentAtMs) > CONFIG_CONSTANTS_.INGEST_CLOCK_SKEW_MS) {
    return apiError_('TIMESTAMP_OUT_OF_RANGE', 'sent_at outside 5-minute tolerance', false);
  }

  const ingestKey = getScriptProp_('INGEST_HMAC_KEY');
  if (!ingestKey) {
    return apiError_('MISCONFIGURED', 'INGEST_HMAC_KEY not configured', false);
  }

  const signingInput = String(req.version) + '\n' + sentAtStr + '\n' + nonce + '\n' + payloadB64;
  if (!verifyHmacSha256Base64Url_(ingestKey, signingInput, signature)) {
    return apiError_('INVALID_SIGNATURE', 'Invalid ingest signature', false);
  }

  // Nonce replay guard within the 5-minute window
  const cache = CacheService.getScriptCache();
  const nonceKey = 'moc_nonce_' + sha256Hex_(nonce);
  if (cache.get(nonceKey)) {
    return apiError_('REPLAY_DETECTED', 'Duplicate nonce', false);
  }
  cache.put(nonceKey, '1', 600);

  let event;
  try {
    event = JSON.parse(base64UrlDecodeToUtf8_(payloadB64));
  } catch (e) {
    return apiError_('BAD_REQUEST', 'Invalid payload_b64 JSON', false);
  }

  if (!event || typeof event !== 'object' || Array.isArray(event)) {
    return apiError_('BAD_REQUEST', 'Invalid event payload type', false);
  }

  const eventId = String(event.event_id || '').trim();
  const messageId = String(event.message_id || '').trim();
  const linkId = String(event.link_id || '').trim();
  const eventType = String(event.event_type || '').trim();
  const observedAtStr = String(event.observed_at || '').trim();
  const schemaVersion = Number(event.schema_version || 1);

  if (!eventId || eventId.length > 128 || !messageId || messageId.length > 128) {
    return apiError_('BAD_REQUEST', 'Invalid event_id or message_id', false);
  }
  if (eventType !== 'open' && eventType !== 'click') {
    return apiError_('BAD_REQUEST', 'Invalid event_type', false);
  }
  if (eventType === 'open' && linkId !== '') {
    return apiError_('BAD_REQUEST', 'open event must not specify link_id', false);
  }
  if (eventType === 'click' && (!linkId || linkId.length > 128)) {
    return apiError_('BAD_REQUEST', 'click event requires valid link_id', false);
  }
  const observedAtMs = Date.parse(observedAtStr);
  if (Number.isNaN(observedAtMs)) {
    return apiError_('BAD_REQUEST', 'Invalid observed_at', false);
  }
  if (schemaVersion !== 1) {
    return apiError_('BAD_REQUEST', 'Unsupported event schema_version', false);
  }

  const userAgent = String(event.user_agent || '').slice(0, CONFIG_CONSTANTS_.MAX_USER_AGENT_LENGTH);
  const isSuspectedAutomation = Boolean(event.is_suspected_automation);
  const exclusionReason = isSuspectedAutomation
    ? String(event.exclusion_reason || 'auto:suspected').slice(0, CONFIG_CONSTANTS_.MAX_REASON_LENGTH)
    : '';

  const lockResult = withScriptLock_(5000, function() {
    const ss = openSpreadsheet_();
    const eventSheet = getSheetOrThrow_(ss, CONFIG_CONSTANTS_.SHEET_NAMES.EVENTS);

    // Idempotent duplicate check (Spec Section 9.3, 10.2, T12)
    const existingEvent = findEventById_(ss, eventId);
    if (existingEvent) {
      return apiOk_({ event_id: eventId, duplicate: true });
    }

    const msg = findMessageById_(ss, messageId);
    if (!msg) {
      return apiError_('MESSAGE_NOT_FOUND', 'Target message_id does not exist', false);
    }

    if (msg.measurement_until) {
      const untilMs = Date.parse(msg.measurement_until);
      if (!Number.isNaN(untilMs) && observedAtMs > untilMs) {
        return apiError_('MEASUREMENT_EXPIRED', 'Measurement period has ended', false);
      }
    }

    if (eventType === 'click') {
      const links = findLinksByMessageId_(ss, messageId);
      const hasLink = links.some(function(l) { return l.link_id === linkId; });
      if (!hasLink) {
        return apiError_('LINK_NOT_FOUND', 'Target link_id does not belong to message_id', false);
      }
    }

    const receivedAtIso = new Date().toISOString();
    const newEvent = {
      event_id: eventId,
      message_id: messageId,
      link_id: eventType === 'open' ? '' : linkId,
      event_type: eventType,
      observed_at: new Date(observedAtMs).toISOString(),
      received_at: receivedAtIso,
      user_agent: userAgent,
      is_suspected_automation: isSuspectedAutomation,
      excluded: isSuspectedAutomation,
      exclusion_reason: exclusionReason,
      schema_version: schemaVersion
    };

    appendRows_(eventSheet, [serializeEventRow_(newEvent)], SHEET_HEADERS_.Events.length);
    bumpCacheEpoch_();

    return apiOk_({ event_id: eventId, duplicate: false });
  });

  if (!lockResult.locked) {
    return apiError_('LOCK_TIMEOUT', 'Sheet lock busy', true);
  }
  return lockResult.result;
}
