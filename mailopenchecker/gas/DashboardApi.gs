/**
 * Authenticated Dashboard API handlers (Section 4.3, 5, 6, 8, 10.3, 13, 14).
 * Public entry point is dashboardApi(request); all helpers end with '_'.
 */

function parseJstDateRangeUtcMs_(dateFromStr, dateToStr) {
  const jstOffset = CONFIG_CONSTANTS_.JST_OFFSET_MS;
  const nowJst = new Date(Date.now() + jstOffset);
  const todayY = nowJst.getUTCFullYear();
  const todayM = nowJst.getUTCMonth();
  const todayD = nowJst.getUTCDate();

  let startMs;
  let endMs;

  if (dateFromStr && /^\d{4}-\d{2}-\d{2}$/.test(dateFromStr)) {
    const p = dateFromStr.split('-');
    startMs = Date.UTC(Number(p[0]), Number(p[1]) - 1, Number(p[2]), 0, 0, 0, 0) - jstOffset;
  } else {
    // Default: last 30 days inclusive in JST
    startMs = Date.UTC(todayY, todayM, todayD - 29, 0, 0, 0, 0) - jstOffset;
  }

  if (dateToStr && /^\d{4}-\d{2}-\d{2}$/.test(dateToStr)) {
    const p = dateToStr.split('-');
    endMs = Date.UTC(Number(p[0]), Number(p[1]) - 1, Number(p[2]), 23, 59, 59, 999) - jstOffset;
  } else {
    endMs = Date.UTC(todayY, todayM, todayD, 23, 59, 59, 999) - jstOffset;
  }

  return { startMs: startMs, endMs: endMs };
}

function formatJstYmd_(utcMs) {
  const d = new Date(utcMs + CONFIG_CONSTANTS_.JST_OFFSET_MS);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  return y + '-' + m + '-' + day;
}

function getMessageSortIso_(msg) {
  return msg.sent_at || msg.created_at || '';
}

function evaluateEvent_(ev, msg) {
  if (ev.excluded) {
    return {
      isEffectiveForMessage: false,
      reason: ev.exclusion_reason || '手動除外'
    };
  }
  if (!msg) {
    return { isEffectiveForMessage: false, reason: '対象メールなし' };
  }
  if (msg.status === CONFIG_CONSTANTS_.STATUSES.INITIALIZING || msg.status === CONFIG_CONSTANTS_.STATUSES.PREPARED) {
    return { isEffectiveForMessage: false, reason: '準備中（送信操作前）のアクセス' };
  }
  if (msg.status === CONFIG_CONSTANTS_.STATUSES.CANCELLED) {
    return { isEffectiveForMessage: false, reason: '送信キャンセル済みメール' };
  }
  if (!msg.send_requested_at) {
    return { isEffectiveForMessage: false, reason: '送信操作時刻未記録（準備中）' };
  }
  const obsMs = Date.parse(ev.observed_at);
  const reqMs = Date.parse(msg.send_requested_at);
  if (!Number.isNaN(obsMs) && !Number.isNaN(reqMs) && obsMs < reqMs) {
    return { isEffectiveForMessage: false, reason: '送信操作前のアクセス' };
  }
  if (msg.measurement_until) {
    const untilMs = Date.parse(msg.measurement_until);
    if (!Number.isNaN(obsMs) && !Number.isNaN(untilMs) && obsMs > untilMs) {
      return { isEffectiveForMessage: false, reason: '計測期間外のアクセス' };
    }
  }
  return { isEffectiveForMessage: true, reason: '' };
}

function buildSnapshotData_(ss) {
  const messages = readAllMessages_(ss);
  const links = readAllLinks_(ss);
  const events = readAllEvents_(ss);

  const msgMap = {};
  for (let i = 0; i < messages.length; i++) {
    msgMap[messages[i].message_id] = messages[i];
  }

  const linksByMsg = {};
  const linkById = {};
  for (let i = 0; i < links.length; i++) {
    const l = links[i];
    linkById[l.link_id] = l;
    if (!linksByMsg[l.message_id]) linksByMsg[l.message_id] = [];
    linksByMsg[l.message_id].push(l);
  }

  const eventsByMsg = {};
  let lastEventReceivedAt = null;
  let lastEventReceivedMs = -1;

  for (let i = 0; i < events.length; i++) {
    const ev = events[i];
    if (!eventsByMsg[ev.message_id]) eventsByMsg[ev.message_id] = [];
    eventsByMsg[ev.message_id].push(ev);

    if (ev.received_at) {
      const rMs = Date.parse(ev.received_at);
      if (!Number.isNaN(rMs) && rMs > lastEventReceivedMs) {
        lastEventReceivedMs = rMs;
        lastEventReceivedAt = ev.received_at;
      }
    }
  }

  const statsByMsg = {};
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    const mEvents = eventsByMsg[m.message_id] || [];
    let openCount = 0;
    let clickCount = 0;
    let excludedCount = 0;
    let autoExcludedCount = 0;
    let firstOpenAt = null;
    let firstClickAt = null;
    const clickedLinkSet = {};

    for (let j = 0; j < mEvents.length; j++) {
      const ev = mEvents[j];
      if (ev.is_suspected_automation && ev.excluded) {
        autoExcludedCount++;
      }
      const evalRes = evaluateEvent_(ev, m);
      if (!evalRes.isEffectiveForMessage) {
        excludedCount++;
        continue;
      }
      if (ev.event_type === 'open') {
        openCount++;
        if (!firstOpenAt || ev.observed_at < firstOpenAt) {
          firstOpenAt = ev.observed_at;
        }
      } else if (ev.event_type === 'click') {
        clickCount++;
        if (ev.link_id) clickedLinkSet[ev.link_id] = true;
        if (!firstClickAt || ev.observed_at < firstClickAt) {
          firstClickAt = ev.observed_at;
        }
      }
    }

    let firstDetectedAt = null;
    if (firstOpenAt && firstClickAt) {
      firstDetectedAt = firstOpenAt < firstClickAt ? firstOpenAt : firstClickAt;
    } else {
      firstDetectedAt = firstOpenAt || firstClickAt;
    }

    const openDetected = openCount > 0;
    const clickDetected = clickCount > 0;
    let openDisplayLabel = '未検知';
    if (openDetected) {
      openDisplayLabel = '検知あり';
    } else if (clickDetected) {
      openDisplayLabel = '画像未検知・クリックあり';
    }

    statsByMsg[m.message_id] = {
      openCount: openCount,
      clickCount: clickCount,
      excludedCount: excludedCount,
      autoExcludedCount: autoExcludedCount,
      openDetected: openDetected,
      clickDetected: clickDetected,
      openDisplayLabel: openDisplayLabel,
      firstOpenAt: firstOpenAt,
      firstClickAt: firstClickAt,
      firstDetectedAt: firstDetectedAt,
      clickedLinkSet: clickedLinkSet
    };
  }

  return {
    messages: messages,
    msgMap: msgMap,
    linksByMsg: linksByMsg,
    linkById: linkById,
    eventsByMsg: eventsByMsg,
    statsByMsg: statsByMsg,
    lastEventReceivedAt: lastEventReceivedAt
  };
}

function computePeriodSummary_(snapshot, startMs, endMs) {
  let confirmedCount = 0;
  let openDetectedCount = 0;
  let clickDetectedCount = 0;
  let automationExcludedCount = 0;

  for (let i = 0; i < snapshot.messages.length; i++) {
    const m = snapshot.messages[i];
    const sortIso = getMessageSortIso_(m);
    const sortMs = Date.parse(sortIso);
    if (Number.isNaN(sortMs) || sortMs < startMs || sortMs > endMs) {
      continue;
    }
    const st = snapshot.statsByMsg[m.message_id];
    automationExcludedCount += st.autoExcludedCount;

    if (m.status !== CONFIG_CONSTANTS_.STATUSES.SENT_CONFIRMED || m.excluded) {
      continue;
    }
    confirmedCount++;
    if (st.openDetected) openDetectedCount++;
    if (st.clickDetected) clickDetectedCount++;
  }

  const estimatedOpenRate = confirmedCount > 0
    ? Math.round((openDetectedCount / confirmedCount) * 1000) / 10
    : null;
  const clickRate = confirmedCount > 0
    ? Math.round((clickDetectedCount / confirmedCount) * 1000) / 10
    : null;

  return {
    confirmed_count: confirmedCount,
    open_detected_count: openDetectedCount,
    estimated_open_rate: estimatedOpenRate,
    click_detected_count: clickDetectedCount,
    click_rate: clickRate,
    last_event_received_at: snapshot.lastEventReceivedAt,
    automation_excluded_count: automationExcludedCount,
    period_from: formatJstYmd_(startMs),
    period_to: formatJstYmd_(endMs)
  };
}

function handleDashboardRequest_(request) {
  if (!request || typeof request !== 'object') {
    return apiError_('BAD_REQUEST', 'Invalid request', false);
  }

  const expectedKey = getScriptProp_('DASHBOARD_KEY');
  if (!expectedKey || !constantTimeEqualsString_(String(request.dashboard_key || ''), expectedKey)) {
    return apiError_('UNAUTHORIZED', '管理キーが正しくありません', false);
  }

  const action = String(request.action || '');
  const payload = (request.payload && typeof request.payload === 'object') ? request.payload : {};

  switch (action) {
    case 'summary':
      return dashSummary_(payload);
    case 'list_messages':
      return dashListMessages_(payload);
    case 'message_detail':
      return dashMessageDetail_(payload);
    case 'update_status':
      return dashUpdateStatus_(payload);
    case 'set_excluded':
      return dashSetExcluded_(payload);
    case 'set_event_excluded':
      return dashSetEventExcluded_(payload);
    default:
      return apiError_('UNKNOWN_ACTION', 'Unknown dashboard action: ' + action, false);
  }
}

function dashSummary_(payload) {
  const range = parseJstDateRangeUtcMs_(payload.date_from, payload.date_to);
  const cacheKey = 'moc_dash_sum_' + getCacheEpoch_() + '_' + range.startMs + '_' + range.endMs;
  const cache = CacheService.getScriptCache();
  const cached = cache.get(cacheKey);
  if (cached) {
    return apiOk_(JSON.parse(cached));
  }

  const ss = openSpreadsheet_();
  const snapshot = buildSnapshotData_(ss);
  const summary = computePeriodSummary_(snapshot, range.startMs, range.endMs);
  const result = {
    summary: summary,
    fetched_at: new Date().toISOString()
  };

  try {
    cache.put(cacheKey, JSON.stringify(result), CONFIG_CONSTANTS_.DASHBOARD_CACHE_TTL_SEC);
  } catch (e) {
    // Ignore cache size errors
  }
  return apiOk_(result);
}

function dashListMessages_(payload) {
  const range = parseJstDateRangeUtcMs_(payload.date_from, payload.date_to);
  const query = String(payload.query || '').trim().toLowerCase();
  const statusFilter = String(payload.status || 'all');
  const openFilter = String(payload.open_state || 'all');
  const clickFilter = String(payload.click_state || 'all');
  const page = Math.max(1, Math.floor(Number(payload.page || 1)));
  const pageSize = Math.min(100, Math.max(1, Math.floor(Number(payload.page_size || 50))));

  const cacheKeyRaw = JSON.stringify([
    getCacheEpoch_(), range.startMs, range.endMs, query, statusFilter, openFilter, clickFilter, page, pageSize
  ]);
  const cacheKey = 'moc_dash_list_' + sha256Hex_(cacheKeyRaw).slice(0, 32);
  const cache = CacheService.getScriptCache();
  const cached = cache.get(cacheKey);
  if (cached) {
    return apiOk_(JSON.parse(cached));
  }

  const ss = openSpreadsheet_();
  const snapshot = buildSnapshotData_(ss);
  const summary = computePeriodSummary_(snapshot, range.startMs, range.endMs);

  const filtered = [];
  for (let i = 0; i < snapshot.messages.length; i++) {
    const m = snapshot.messages[i];
    const sortIso = getMessageSortIso_(m);
    const sortMs = Date.parse(sortIso);
    if (Number.isNaN(sortMs) || sortMs < range.startMs || sortMs > range.endMs) {
      continue;
    }

    if (query) {
      const subj = (m.subject || '').toLowerCase();
      const rcpt = (m.recipient_email || '').toLowerCase();
      if (subj.indexOf(query) === -1 && rcpt.indexOf(query) === -1) {
        continue;
      }
    }

    if (statusFilter !== 'all' && m.status !== statusFilter) {
      continue;
    }

    const st = snapshot.statsByMsg[m.message_id];
    if (openFilter === 'detected' && !st.openDetected) continue;
    if (openFilter === 'undetected' && st.openDetected) continue;
    if (openFilter === 'undetected_with_click' && (st.openDetected || !st.clickDetected)) continue;

    if (clickFilter === 'detected' && !st.clickDetected) continue;
    if (clickFilter === 'undetected' && st.clickDetected) continue;

    filtered.push({
      message_id: m.message_id,
      created_at: m.created_at,
      send_requested_at: m.send_requested_at,
      sent_at: m.sent_at,
      sort_at: sortIso,
      sort_ms: sortMs,
      confirmed_at: m.confirmed_at,
      confirmation_source: m.confirmation_source,
      sender_email: m.sender_email,
      recipient_email: m.recipient_email,
      subject: m.subject,
      status: m.status,
      excluded: m.excluded,
      note: m.note,
      measurement_until: m.measurement_until,
      open_detected: st.openDetected,
      open_request_count: st.openCount,
      open_display_label: st.openDisplayLabel,
      click_detected: st.clickDetected,
      click_count: st.clickCount,
      first_detected_at: st.firstDetectedAt,
      first_open_at: st.firstOpenAt,
      first_click_at: st.firstClickAt,
      excluded_event_count: st.excludedCount
    });
  }

  filtered.sort(function(a, b) {
    return b.sort_ms - a.sort_ms;
  });

  const totalItems = filtered.length;
  const totalPages = Math.max(1, Math.ceil(totalItems / pageSize));
  const safePage = Math.min(page, totalPages);
  const startIdx = (safePage - 1) * pageSize;
  const items = filtered.slice(startIdx, startIdx + pageSize).map(function(item) {
    const copy = Object.assign({}, item);
    delete copy.sort_ms;
    return copy;
  });

  const result = {
    summary: summary,
    items: items,
    pagination: {
      page: safePage,
      page_size: pageSize,
      total_items: totalItems,
      total_pages: totalPages
    },
    fetched_at: new Date().toISOString()
  };

  try {
    cache.put(cacheKey, JSON.stringify(result), CONFIG_CONSTANTS_.DASHBOARD_CACHE_TTL_SEC);
  } catch (e) {
    // Ignore cache quota/size errors
  }
  return apiOk_(result);
}

function dashMessageDetail_(payload) {
  const messageId = String(payload.message_id || '').trim();
  if (!messageId) {
    return apiError_('BAD_REQUEST', 'message_id is required', false);
  }
  const eventPage = Math.max(1, Math.floor(Number(payload.event_page || 1)));
  const eventPageSize = Math.min(50, Math.max(1, Math.floor(Number(payload.event_page_size || 20))));
  const range = parseJstDateRangeUtcMs_(payload.date_from, payload.date_to);

  const ss = openSpreadsheet_();
  const snapshot = buildSnapshotData_(ss);
  const msg = snapshot.msgMap[messageId];
  if (!msg) {
    return apiError_('NOT_FOUND', 'Message not found', false);
  }

  // Compute URL-level click rate across confirmed messages in the selected period
  const urlDenom = {};
  const urlNumer = {};
  for (let i = 0; i < snapshot.messages.length; i++) {
    const m = snapshot.messages[i];
    if (m.status !== CONFIG_CONSTANTS_.STATUSES.SENT_CONFIRMED || m.excluded) continue;
    const sortMs = Date.parse(getMessageSortIso_(m));
    if (Number.isNaN(sortMs) || sortMs < range.startMs || sortMs > range.endMs) continue;

    const mLinks = snapshot.linksByMsg[m.message_id] || [];
    const st = snapshot.statsByMsg[m.message_id];
    const seenUrlsInMsg = {};
    const clickedUrlsInMsg = {};
    for (let j = 0; j < mLinks.length; j++) {
      const l = mLinks[j];
      seenUrlsInMsg[l.destination_url] = true;
      if (st.clickedLinkSet[l.link_id]) {
        clickedUrlsInMsg[l.destination_url] = true;
      }
    }
    Object.keys(seenUrlsInMsg).forEach(function(u) {
      urlDenom[u] = (urlDenom[u] || 0) + 1;
      if (clickedUrlsInMsg[u]) {
        urlNumer[u] = (urlNumer[u] || 0) + 1;
      }
    });
  }

  const mLinks = snapshot.linksByMsg[messageId] || [];
  const mEvents = snapshot.eventsByMsg[messageId] || [];
  const linkStats = {};
  for (let i = 0; i < mLinks.length; i++) {
    linkStats[mLinks[i].link_id] = {
      effective_click_count: 0,
      first_click_at: null,
      last_click_at: null
    };
  }

  let effectiveEventCount = 0;
  let excludedEventCount = 0;
  let automationExcludedCount = 0;

  const formattedEvents = mEvents.map(function(ev) {
    if (ev.is_suspected_automation && ev.excluded) {
      automationExcludedCount++;
    }
    const evalRes = evaluateEvent_(ev, msg);
    let effectiveForRates = evalRes.isEffectiveForMessage;
    let displayExclusionReason = evalRes.reason;

    if (!evalRes.isEffectiveForMessage) {
      excludedEventCount++;
    } else {
      effectiveEventCount++;
      if (msg.excluded) {
        effectiveForRates = false;
        displayExclusionReason = 'メール全体が集計除外に設定されています';
      } else if (msg.status !== CONFIG_CONSTANTS_.STATUSES.SENT_CONFIRMED) {
        effectiveForRates = false;
        displayExclusionReason = 'メールが送信未確認のため率集計には含まれません';
      }

      if (ev.event_type === 'click' && ev.link_id && linkStats[ev.link_id]) {
        const ls = linkStats[ev.link_id];
        ls.effective_click_count++;
        if (!ls.first_click_at || ev.observed_at < ls.first_click_at) {
          ls.first_click_at = ev.observed_at;
        }
        if (!ls.last_click_at || ev.observed_at > ls.last_click_at) {
          ls.last_click_at = ev.observed_at;
        }
      }
    }

    const linked = ev.link_id ? snapshot.linkById[ev.link_id] : null;
    return {
      event_id: ev.event_id,
      event_type: ev.event_type,
      link_id: ev.link_id,
      destination_url: linked ? linked.destination_url : '',
      observed_at: ev.observed_at,
      received_at: ev.received_at,
      user_agent: ev.user_agent,
      is_suspected_automation: ev.is_suspected_automation,
      excluded: ev.excluded,
      exclusion_reason: ev.exclusion_reason,
      is_effective_for_message: evalRes.isEffectiveForMessage,
      is_effective_for_rates: effectiveForRates,
      effective_exclusion_reason: displayExclusionReason
    };
  });

  formattedEvents.sort(function(a, b) {
    return Date.parse(b.observed_at) - Date.parse(a.observed_at);
  });

  const totalEvents = formattedEvents.length;
  const totalEventPages = Math.max(1, Math.ceil(totalEvents / eventPageSize));
  const safeEventPage = Math.min(eventPage, totalEventPages);
  const evStart = (safeEventPage - 1) * eventPageSize;
  const pagedEvents = formattedEvents.slice(evStart, evStart + eventPageSize);

  const linksDetail = mLinks.map(function(l) {
    const ls = linkStats[l.link_id];
    const denom = urlDenom[l.destination_url] || 0;
    const numer = urlNumer[l.destination_url] || 0;
    const urlClickRate = denom > 0 ? Math.round((numer / denom) * 1000) / 10 : null;
    return {
      link_id: l.link_id,
      destination_url: l.destination_url,
      clicked: ls.effective_click_count > 0,
      effective_click_count: ls.effective_click_count,
      first_click_at: ls.first_click_at,
      last_click_at: ls.last_click_at,
      url_click_rate: urlClickRate,
      url_click_rate_denom: denom,
      url_click_rate_numer: numer
    };
  });

  return apiOk_({
    message: {
      message_id: msg.message_id,
      created_at: msg.created_at,
      send_requested_at: msg.send_requested_at,
      sent_at: msg.sent_at,
      confirmed_at: msg.confirmed_at,
      confirmation_source: msg.confirmation_source,
      sender_email: msg.sender_email,
      recipient_email: msg.recipient_email,
      subject: msg.subject,
      status: msg.status,
      excluded: msg.excluded,
      note: msg.note,
      measurement_until: msg.measurement_until,
      updated_at: msg.updated_at
    },
    links: linksDetail,
    counts: {
      effective_event_count: effectiveEventCount,
      excluded_event_count: excludedEventCount,
      automation_excluded_count: automationExcludedCount
    },
    events: pagedEvents,
    event_pagination: {
      page: safeEventPage,
      page_size: eventPageSize,
      total_items: totalEvents,
      total_pages: totalEventPages
    }
  });
}

function dashUpdateStatus_(payload) {
  const messageId = String(payload.message_id || '').trim();
  const newStatus = String(payload.status || '').trim();
  const note = String(payload.note || '').trim().slice(0, CONFIG_CONSTANTS_.MAX_NOTE_LENGTH);

  if (!messageId) {
    return apiError_('BAD_REQUEST', 'message_id is required', false);
  }
  if (newStatus !== CONFIG_CONSTANTS_.STATUSES.SENT_CONFIRMED &&
      newStatus !== CONFIG_CONSTANTS_.STATUSES.CANCELLED) {
    return apiError_('BAD_REQUEST', '手動変更できる状態は sent_confirmed または cancelled のみです', false);
  }

  let customSentAtIso = '';
  if (payload.sent_at !== undefined && payload.sent_at !== null && String(payload.sent_at).trim() !== '') {
    const parsed = Date.parse(String(payload.sent_at).trim());
    if (Number.isNaN(parsed)) {
      return apiError_('VALIDATION_ERROR', '送信日時の形式が不正です', false);
    }
    customSentAtIso = new Date(parsed).toISOString();
  }

  const lockResult = withScriptLock_(5000, function() {
    const ss = openSpreadsheet_();
    const msgSheet = getSheetOrThrow_(ss, CONFIG_CONSTANTS_.SHEET_NAMES.MESSAGES);
    const msg = findMessageById_(ss, messageId);
    if (!msg) {
      return apiError_('NOT_FOUND', 'Message not found', false);
    }

    const nowIso = new Date().toISOString();
    msg.status = newStatus;
    if (newStatus === CONFIG_CONSTANTS_.STATUSES.SENT_CONFIRMED) {
      msg.confirmation_source = 'manual';
      msg.confirmed_at = nowIso;
      if (customSentAtIso) {
        msg.sent_at = customSentAtIso;
      } else if (!msg.sent_at) {
        msg.sent_at = msg.send_requested_at || msg.created_at || nowIso;
      }
      if (!msg.send_requested_at) {
        msg.send_requested_at = msg.sent_at;
      }
    }
    if (note) {
      msg.note = note;
    }
    msg.updated_at = nowIso;
    updateRow_(msgSheet, msg._row, serializeMessageRow_(msg), SHEET_HEADERS_.Messages.length);
    bumpCacheEpoch_();

    return apiOk_({
      message_id: msg.message_id,
      status: msg.status,
      sent_at: msg.sent_at,
      confirmed_at: msg.confirmed_at,
      confirmation_source: msg.confirmation_source,
      note: msg.note
    });
  });

  if (!lockResult.locked) {
    return apiError_('LOCK_TIMEOUT', 'Lock timeout', true);
  }
  return lockResult.result;
}

function dashSetExcluded_(payload) {
  const messageId = String(payload.message_id || '').trim();
  const excluded = Boolean(payload.excluded);
  const note = String(payload.note || '').trim().slice(0, CONFIG_CONSTANTS_.MAX_NOTE_LENGTH);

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

    msg.excluded = excluded;
    if (note || !excluded) {
      msg.note = note;
    }
    msg.updated_at = new Date().toISOString();
    updateRow_(msgSheet, msg._row, serializeMessageRow_(msg), SHEET_HEADERS_.Messages.length);
    bumpCacheEpoch_();

    return apiOk_({
      message_id: msg.message_id,
      excluded: msg.excluded,
      note: msg.note
    });
  });

  if (!lockResult.locked) {
    return apiError_('LOCK_TIMEOUT', 'Lock timeout', true);
  }
  return lockResult.result;
}

function dashSetEventExcluded_(payload) {
  const eventId = String(payload.event_id || '').trim();
  const excluded = Boolean(payload.excluded);
  const reason = String(payload.exclusion_reason || '').trim().slice(0, CONFIG_CONSTANTS_.MAX_REASON_LENGTH);

  if (!eventId) {
    return apiError_('BAD_REQUEST', 'event_id is required', false);
  }
  if (excluded && !reason) {
    return apiError_('VALIDATION_ERROR', '除外理由を入力してください', false);
  }

  const lockResult = withScriptLock_(5000, function() {
    const ss = openSpreadsheet_();
    const evSheet = getSheetOrThrow_(ss, CONFIG_CONSTANTS_.SHEET_NAMES.EVENTS);
    const ev = findEventById_(ss, eventId);
    if (!ev) {
      return apiError_('NOT_FOUND', 'Event not found', false);
    }

    ev.excluded = excluded;
    ev.exclusion_reason = excluded ? reason : '';
    updateRow_(evSheet, ev._row, serializeEventRow_(ev), SHEET_HEADERS_.Events.length);
    bumpCacheEpoch_();

    return apiOk_({
      event_id: ev.event_id,
      excluded: ev.excluded,
      exclusion_reason: ev.exclusion_reason
    });
  });

  if (!lockResult.locked) {
    return apiError_('LOCK_TIMEOUT', 'Lock timeout', true);
  }
  return lockResult.result;
}
