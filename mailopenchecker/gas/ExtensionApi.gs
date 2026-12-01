/**
 * Extension API handlers (Section 4.1, 4.2, 5, 10.1).
 * Handles: health, register_message, mark_send_requested, confirm_sent, mark_unknown, cancel_message.
 */

function isValidEmailAddress_(email) {
  if (typeof email !== 'string') return false;
  if (email.length === 0 || email.length > CONFIG_CONSTANTS_.MAX_EMAIL_LENGTH) return false;
  if (/[\x00-\x1f\x7f]/.test(email)) return false;
  return /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(email);
}

function validateAndNormalizeUrl_(rawUrl, workersBaseUrl) {
  if (typeof rawUrl !== 'string') return { ok: false, error: 'URL must be a string' };
  if (rawUrl.length === 0 || rawUrl.length > CONFIG_CONSTANTS_.MAX_URL_LENGTH) {
    return { ok: false, error: 'URL length exceeds limit (2048)' };
  }
  if (/[\x00-\x1f\x7f]/.test(rawUrl)) {
    return { ok: false, error: 'URL contains control characters' };
  }
  const match = /^(https?):\/\/([^\/?#]+)(.*)$/i.exec(rawUrl);
  if (!match) {
    return { ok: false, error: 'Only http:// and https:// URLs are allowed' };
  }
  const authority = match[2];
  if (authority.indexOf('@') !== -1) {
    return { ok: false, error: 'URLs containing username or password are not allowed' };
  }
  if (!authority || authority.indexOf('.') === -1 && authority.indexOf('localhost') !== 0 && authority.indexOf(':') === -1) {
    // Allow valid hostnames/localhost/IPv6
    return { ok: false, error: 'Invalid URL host' };
  }
  if (workersBaseUrl) {
    const normalizedPrefix = workersBaseUrl.toLowerCase();
    const lowerUrl = rawUrl.toLowerCase();
    if (lowerUrl.indexOf(normalizedPrefix + '/o/') === 0 || lowerUrl.indexOf(normalizedPrefix + '/c/') === 0) {
      return { ok: false, error: 'Cannot re-wrap tracking URL' };
    }
  }
  return { ok: true, url: rawUrl };
}

function handleExtensionApiRequest_(req) {
  if (!req || typeof req !== 'object') {
    return apiError_('BAD_REQUEST', 'Invalid JSON body', false);
  }
  if (req.api_version !== CONFIG_CONSTANTS_.API_VERSION) {
    return apiError_('UNSUPPORTED_VERSION', 'Unsupported api_version', false);
  }

  const expectedExtKey = getScriptProp_('EXTENSION_KEY');
  if (!expectedExtKey || !constantTimeEqualsString_(String(req.extension_key || ''), expectedExtKey)) {
    return apiError_('UNAUTHORIZED', 'Invalid extension key', false);
  }

  const action = String(req.action || '');
  const payload = (req.payload && typeof req.payload === 'object') ? req.payload : {};
  const requestId = req.request_id !== undefined ? String(req.request_id) : '';

  switch (action) {
    case 'health':
      return extActionHealth_();
    case 'register_message':
      return extActionRegisterMessage_(requestId, payload);
    case 'mark_send_requested':
      return extActionMarkSendRequested_(requestId, payload);
    case 'confirm_sent':
      return extActionConfirmSent_(payload);
    case 'mark_unknown':
      return extActionMarkUnknown_(payload);
    case 'cancel_message':
      return extActionCancelMessage_(payload);
    default:
      return apiError_('UNKNOWN_ACTION', 'Unsupported action: ' + action, false);
  }
}

function extActionHealth_() {
  const cfg = getSystemHealthConfig_();
  let spreadsheetReady = false;
  if (cfg.spreadsheetId) {
    try {
      const ss = openSpreadsheet_();
      getSheetOrThrow_(ss, CONFIG_CONSTANTS_.SHEET_NAMES.MESSAGES);
      getSheetOrThrow_(ss, CONFIG_CONSTANTS_.SHEET_NAMES.LINKS);
      getSheetOrThrow_(ss, CONFIG_CONSTANTS_.SHEET_NAMES.EVENTS);
      spreadsheetReady = true;
    } catch (e) {
      spreadsheetReady = false;
    }
  }

  const systemOk = cfg.missing.length === 0 && spreadsheetReady;
  return apiOk_({
    api_version: CONFIG_CONSTANTS_.API_VERSION,
    workers_base_url: cfg.workersBaseUrl,
    tracking_key_version: cfg.trackingKeyVersion,
    spreadsheet_ready: spreadsheetReady,
    system_status: systemOk ? 'ok' : 'misconfigured',
    missing_properties: cfg.missing
  });
}

function extActionRegisterMessage_(requestId, payload) {
  const cfg = getSystemHealthConfig_();
  if (cfg.missing.length > 0) {
    return apiError_('MISCONFIGURED', 'Server configuration incomplete: ' + cfg.missing.join(', '), false);
  }

  if (!requestId || requestId.length > CONFIG_CONSTANTS_.MAX_REQUEST_ID_LENGTH) {
    return apiError_('BAD_REQUEST', 'request_id is required (max 128 chars)', false);
  }

  const deviceId = String(payload.device_id || '').trim();
  if (!deviceId || deviceId.length > CONFIG_CONSTANTS_.MAX_DEVICE_ID_LENGTH) {
    return apiError_('BAD_REQUEST', 'device_id is required (max 128 chars)', false);
  }

  const senderEmail = String(payload.sender_email || '').trim();
  const recipientEmail = String(payload.recipient_email || '').trim();
  if (!isValidEmailAddress_(senderEmail)) {
    return apiError_('VALIDATION_ERROR', '送信元メールアドレスが不正です', false);
  }
  if (!isValidEmailAddress_(recipientEmail)) {
    return apiError_('VALIDATION_ERROR', '宛先メールアドレスが不正です', false);
  }

  const subject = payload.subject !== undefined && payload.subject !== null ? String(payload.subject) : '';
  if (subject.length > CONFIG_CONSTANTS_.MAX_SUBJECT_LENGTH) {
    return apiError_('VALIDATION_ERROR', '件名が上限(500文字)を超えています', false);
  }
  if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(subject)) {
    return apiError_('VALIDATION_ERROR', '件名に不正な制御文字が含まれています', false);
  }

  if (payload.body_bytes !== undefined && Number(payload.body_bytes) > CONFIG_CONSTANTS_.MAX_PAYLOAD_BYTES) {
    return apiError_('VALIDATION_ERROR', '本文サイズが上限(256KB)を超えています', false);
  }

  const preparationHash = String(payload.preparation_hash || '').trim();
  if (!preparationHash || preparationHash.length > 128) {
    return apiError_('BAD_REQUEST', 'preparation_hash is required', false);
  }

  const rawUrls = Array.isArray(payload.urls) ? payload.urls : [];
  if (rawUrls.length > CONFIG_CONSTANTS_.MAX_LINKS_PER_MESSAGE) {
    return apiError_('VALIDATION_ERROR', 'リンク数が上限(100件)を超えています', false);
  }

  const uniqueUrls = [];
  const seenUrl = {};
  for (let i = 0; i < rawUrls.length; i++) {
    const check = validateAndNormalizeUrl_(rawUrls[i], cfg.workersBaseUrl);
    if (!check.ok) {
      return apiError_('VALIDATION_ERROR', 'リンクURLが不正です: ' + check.error, false);
    }
    if (!seenUrl[check.url]) {
      seenUrl[check.url] = true;
      uniqueUrls.push(check.url);
    }
  }

  const lockResult = withScriptLock_(5000, function() {
    const ss = openSpreadsheet_();
    const msgSheet = getSheetOrThrow_(ss, CONFIG_CONSTANTS_.SHEET_NAMES.MESSAGES);
    const linkSheet = getSheetOrThrow_(ss, CONFIG_CONSTANTS_.SHEET_NAMES.LINKS);

    const existing = findMessageByRequestId_(ss, requestId);
    if (existing) {
      if (existing.status === CONFIG_CONSTANTS_.STATUSES.SENT_CONFIRMED) {
        return apiError_('CONFLICT', '送信確認済みのメールは再登録できません', false);
      }
      if (existing.status === CONFIG_CONSTANTS_.STATUSES.CANCELLED) {
        return apiError_('CONFLICT', 'キャンセル済みの登録は再利用できません', false);
      }

      const existingLinks = findLinksByMessageId_(ss, existing.message_id);
      const existingUrlSet = existingLinks.map(function(l) { return l.destination_url; });

      const sameFields =
        existing.sender_email === senderEmail &&
        existing.recipient_email === recipientEmail &&
        existing.subject === subject &&
        existing.preparation_hash === preparationHash;

      if (!sameFields) {
        return apiError_('CONFLICT', '同じrequest_idで異なる内容が送信されました', false);
      }

      if (existing.status === CONFIG_CONSTANTS_.STATUSES.INITIALIZING) {
        // Resume interrupted initialization: ensure all missing links are written
        const nowIso = new Date().toISOString();
        const existingMap = {};
        for (let i = 0; i < existingLinks.length; i++) {
          existingMap[existingLinks[i].destination_url] = existingLinks[i];
        }
        const missingLinks = [];
        for (let i = 0; i < uniqueUrls.length; i++) {
          if (!existingMap[uniqueUrls[i]]) {
            missingLinks.push({
              link_id: Utilities.getUuid(),
              message_id: existing.message_id,
              destination_url: uniqueUrls[i],
              created_at: nowIso,
              key_version: cfg.trackingKeyVersion
            });
          }
        }
        if (missingLinks.length > 0) {
          const rows = missingLinks.map(serializeLinkRow_);
          appendRows_(linkSheet, rows, SHEET_HEADERS_.Links.length);
          existingLinks.push.apply(existingLinks, missingLinks);
        }
        existing.status = CONFIG_CONSTANTS_.STATUSES.PREPARED;
        existing.updated_at = nowIso;
        updateRow_(msgSheet, existing._row, serializeMessageRow_(existing), SHEET_HEADERS_.Messages.length);
        bumpCacheEpoch_();
      } else {
        if (existingUrlSet.length !== uniqueUrls.length ||
            existingUrlSet.some(function(u, idx) { return u !== uniqueUrls[idx]; })) {
          return apiError_('CONFLICT', '同じrequest_idで異なるリンク一覧が送信されました', false);
        }
      }

      const openUrlExisting = buildOpenTrackingUrl_(
        cfg.workersBaseUrl,
        cfg.trackingKeyVersion,
        existing.message_id,
        existing.measurement_until,
        cfg.trackingSignKey
      );
      const linkDtosExisting = existingLinks.map(function(l) {
        return {
          link_id: l.link_id,
          destination_url: l.destination_url,
          tracking_url: buildClickTrackingUrl_(
            cfg.workersBaseUrl,
            l.key_version || cfg.trackingKeyVersion,
            existing.message_id,
            l.link_id,
            l.destination_url,
            existing.measurement_until,
            cfg.trackingSignKey
          )
        };
      });

      return apiOk_({
        message_id: existing.message_id,
        status: existing.status,
        open_url: openUrlExisting,
        links: linkDtosExisting,
        measurement_until: existing.measurement_until,
        key_version: cfg.trackingKeyVersion,
        idempotent_replay: true
      });
    }

    // Create new registration
    const now = new Date();
    const nowIso = now.toISOString();
    const measurementUntilIso = new Date(now.getTime() + cfg.measurementDays * 86400000).toISOString();
    const messageId = Utilities.getUuid();

    const openUrl = buildOpenTrackingUrl_(
      cfg.workersBaseUrl,
      cfg.trackingKeyVersion,
      messageId,
      measurementUntilIso,
      cfg.trackingSignKey
    );
    if (openUrl.length > CONFIG_CONSTANTS_.MAX_TRACKING_URL_LENGTH) {
      return apiError_('VALIDATION_ERROR', '生成された開封計測URLが長すぎます', false);
    }

    const linkRecords = [];
    const linkDtos = [];
    for (let i = 0; i < uniqueUrls.length; i++) {
      const linkId = Utilities.getUuid();
      const destUrl = uniqueUrls[i];
      const trackingUrl = buildClickTrackingUrl_(
        cfg.workersBaseUrl,
        cfg.trackingKeyVersion,
        messageId,
        linkId,
        destUrl,
        measurementUntilIso,
        cfg.trackingSignKey
      );
      if (trackingUrl.length > CONFIG_CONSTANTS_.MAX_TRACKING_URL_LENGTH) {
        return apiError_('VALIDATION_ERROR', '生成されたクリック計測URLが長すぎます: ' + destUrl.slice(0, 60), false);
      }
      linkRecords.push({
        link_id: linkId,
        message_id: messageId,
        destination_url: destUrl,
        created_at: nowIso,
        key_version: cfg.trackingKeyVersion
      });
      linkDtos.push({
        link_id: linkId,
        destination_url: destUrl,
        tracking_url: trackingUrl
      });
    }

    // Step 1: Isolate partial registration as 'initializing'
    const newMsg = {
      message_id: messageId,
      request_id: requestId,
      device_id: deviceId,
      created_at: nowIso,
      sender_email: senderEmail,
      recipient_email: recipientEmail,
      subject: subject,
      status: CONFIG_CONSTANTS_.STATUSES.INITIALIZING,
      send_requested_at: '',
      sent_at: '',
      confirmed_at: '',
      confirmation_source: '',
      measurement_until: measurementUntilIso,
      excluded: false,
      note: '',
      updated_at: nowIso,
      preparation_hash: preparationHash
    };
    appendRows_(msgSheet, [serializeMessageRow_(newMsg)], SHEET_HEADERS_.Messages.length);
    const writtenRow = msgSheet.getLastRow();

    // Step 2: Batch write Links
    if (linkRecords.length > 0) {
      appendRows_(linkSheet, linkRecords.map(serializeLinkRow_), SHEET_HEADERS_.Links.length);
    }

    // Step 3: Mark 'prepared'
    newMsg.status = CONFIG_CONSTANTS_.STATUSES.PREPARED;
    newMsg.updated_at = new Date().toISOString();
    updateRow_(msgSheet, writtenRow, serializeMessageRow_(newMsg), SHEET_HEADERS_.Messages.length);
    bumpCacheEpoch_();

    return apiOk_({
      message_id: messageId,
      status: newMsg.status,
      open_url: openUrl,
      links: linkDtos,
      measurement_until: measurementUntilIso,
      key_version: cfg.trackingKeyVersion,
      idempotent_replay: false
    });
  });

  if (!lockResult.locked) {
    return apiError_('LOCK_TIMEOUT', 'スプレッドシートが混雑しています。再試行してください', true);
  }
  return lockResult.result;
}

function extActionMarkSendRequested_(requestId, payload) {
  const messageId = String(payload.message_id || '').trim();
  if (!messageId) {
    return apiError_('BAD_REQUEST', 'message_id is required', false);
  }

  const lockResult = withScriptLock_(5000, function() {
    const ss = openSpreadsheet_();
    const msgSheet = getSheetOrThrow_(ss, CONFIG_CONSTANTS_.SHEET_NAMES.MESSAGES);
    const msg = findMessageById_(ss, messageId);
    if (!msg) {
      return apiError_('NOT_FOUND', 'Message not found', false);
    }
    if (requestId && msg.request_id !== requestId) {
      return apiError_('CONFLICT', 'request_id mismatch', false);
    }
    if (payload.preparation_hash && msg.preparation_hash !== String(payload.preparation_hash)) {
      return apiError_('CONFLICT', '送信内容が登録時から変更されています', false);
    }
    if (msg.status === CONFIG_CONSTANTS_.STATUSES.SENT_CONFIRMED || msg.status === CONFIG_CONSTANTS_.STATUSES.CANCELLED) {
      return apiError_('CONFLICT', 'このメールの状態では送信受付できません: ' + msg.status, false);
    }
    if (msg.status === CONFIG_CONSTANTS_.STATUSES.SEND_REQUESTED) {
      return apiOk_({
        message_id: msg.message_id,
        status: msg.status,
        send_requested_at: msg.send_requested_at
      });
    }

    const nowIso = new Date().toISOString();
    msg.status = CONFIG_CONSTANTS_.STATUSES.SEND_REQUESTED;
    msg.send_requested_at = nowIso;
    msg.sent_at = nowIso;
    msg.updated_at = nowIso;
    updateRow_(msgSheet, msg._row, serializeMessageRow_(msg), SHEET_HEADERS_.Messages.length);
    bumpCacheEpoch_();

    return apiOk_({
      message_id: msg.message_id,
      status: msg.status,
      send_requested_at: msg.send_requested_at
    });
  });

  if (!lockResult.locked) {
    return apiError_('LOCK_TIMEOUT', 'Lock timeout', true);
  }
  return lockResult.result;
}

function extActionConfirmSent_(payload) {
  const messageId = String(payload.message_id || '').trim();
  const source = String(payload.confirmation_source || 'gmail_ui').trim();
  if (!messageId) {
    return apiError_('BAD_REQUEST', 'message_id is required', false);
  }
  if (source !== 'gmail_ui') {
    return apiError_('BAD_REQUEST', 'Extension confirmation_source must be gmail_ui', false);
  }

  let confirmedAtIso = new Date().toISOString();
  if (payload.confirmed_at) {
    const parsed = Date.parse(String(payload.confirmed_at));
    if (!Number.isNaN(parsed)) {
      confirmedAtIso = new Date(parsed).toISOString();
    }
  }

  const lockResult = withScriptLock_(5000, function() {
    const ss = openSpreadsheet_();
    const msgSheet = getSheetOrThrow_(ss, CONFIG_CONSTANTS_.SHEET_NAMES.MESSAGES);
    const msg = findMessageById_(ss, messageId);
    if (!msg) {
      return apiError_('NOT_FOUND', 'Message not found', false);
    }
    if (msg.status === CONFIG_CONSTANTS_.STATUSES.CANCELLED) {
      return apiError_('CONFLICT', 'Cancelled message cannot be confirmed', false);
    }
    if (msg.status === CONFIG_CONSTANTS_.STATUSES.SENT_CONFIRMED) {
      return apiOk_({
        message_id: msg.message_id,
        status: msg.status,
        confirmed_at: msg.confirmed_at,
        confirmation_source: msg.confirmation_source
      });
    }
    if (msg.status !== CONFIG_CONSTANTS_.STATUSES.SEND_REQUESTED && msg.status !== CONFIG_CONSTANTS_.STATUSES.SEND_UNKNOWN) {
      return apiError_('CONFLICT', 'Cannot confirm message from status: ' + msg.status, false);
    }

    const nowIso = new Date().toISOString();
    msg.status = CONFIG_CONSTANTS_.STATUSES.SENT_CONFIRMED;
    msg.confirmation_source = source;
    msg.confirmed_at = confirmedAtIso;
    if (!msg.sent_at) {
      msg.sent_at = msg.send_requested_at || confirmedAtIso;
    }
    msg.updated_at = nowIso;
    updateRow_(msgSheet, msg._row, serializeMessageRow_(msg), SHEET_HEADERS_.Messages.length);
    bumpCacheEpoch_();

    return apiOk_({
      message_id: msg.message_id,
      status: msg.status,
      confirmed_at: msg.confirmed_at,
      confirmation_source: msg.confirmation_source
    });
  });

  if (!lockResult.locked) {
    return apiError_('LOCK_TIMEOUT', 'Lock timeout', true);
  }
  return lockResult.result;
}

function extActionMarkUnknown_(payload) {
  const messageId = String(payload.message_id || '').trim();
  const reason = String(payload.reason || '送信結果を自動確認できませんでした').slice(0, CONFIG_CONSTANTS_.MAX_NOTE_LENGTH);
  if (!messageId) {
    return apiError_('BAD_REQUEST', 'message_id is required', false);
  }

  const lockResult = withScriptLock_(5000, function() {
    const ss = openSpreadsheet_();
    const msgSheet = getSheetOrThrow_(ss, CONFIG_CONSTANTS_.SHEET_NAMES.MESSAGES);
    const msg = findMessageById_(ss, messageId);
    if (!msg) {
      return apiError_('NOT_FOUND', 'Message not found', false);
    }
    if (msg.status === CONFIG_CONSTANTS_.STATUSES.SENT_CONFIRMED || msg.status === CONFIG_CONSTANTS_.STATUSES.CANCELLED) {
      return apiOk_({ message_id: msg.message_id, status: msg.status });
    }

    const nowIso = new Date().toISOString();
    msg.status = CONFIG_CONSTANTS_.STATUSES.SEND_UNKNOWN;
    msg.note = reason;
    msg.updated_at = nowIso;
    updateRow_(msgSheet, msg._row, serializeMessageRow_(msg), SHEET_HEADERS_.Messages.length);
    bumpCacheEpoch_();

    return apiOk_({
      message_id: msg.message_id,
      status: msg.status
    });
  });

  if (!lockResult.locked) {
    return apiError_('LOCK_TIMEOUT', 'Lock timeout', true);
  }
  return lockResult.result;
}

function extActionCancelMessage_(payload) {
  const messageId = String(payload.message_id || '').trim();
  const reason = String(payload.reason || '送信を中止しました').slice(0, CONFIG_CONSTANTS_.MAX_NOTE_LENGTH);
  if (!messageId) {
    return apiError_('BAD_REQUEST', 'message_id is required', false);
  }

  const lockResult = withScriptLock_(5000, function() {
    const ss = openSpreadsheet_();
    const msgSheet = getSheetOrThrow_(ss, CONFIG_CONSTANTS_.SHEET_NAMES.MESSAGES);
    const msg = findMessageById_(ss, messageId);
    if (!msg) {
      return apiError_('NOT_FOUND', 'Message not found', false);
    }
    if (msg.status === CONFIG_CONSTANTS_.STATUSES.SENT_CONFIRMED) {
      return apiError_('CONFLICT', '送信確認済みのメールはキャンセルできません', false);
    }

    const nowIso = new Date().toISOString();
    msg.status = CONFIG_CONSTANTS_.STATUSES.CANCELLED;
    msg.note = reason;
    msg.updated_at = nowIso;
    updateRow_(msgSheet, msg._row, serializeMessageRow_(msg), SHEET_HEADERS_.Messages.length);
    bumpCacheEpoch_();

    return apiOk_({
      message_id: msg.message_id,
      status: msg.status
    });
  });

  if (!lockResult.locked) {
    return apiError_('LOCK_TIMEOUT', 'Lock timeout', true);
  }
  return lockResult.result;
}
