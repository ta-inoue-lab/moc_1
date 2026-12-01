/**
 * Initialization, backup, and retention cleanup helpers (Section 9, 14, 15).
 */

function initSpreadsheetInternal_() {
  const ss = openSpreadsheet_();
  ensureSheetWithHeaders_(ss, CONFIG_CONSTANTS_.SHEET_NAMES.MESSAGES, SHEET_HEADERS_.Messages);
  ensureSheetWithHeaders_(ss, CONFIG_CONSTANTS_.SHEET_NAMES.LINKS, SHEET_HEADERS_.Links);
  ensureSheetWithHeaders_(ss, CONFIG_CONSTANTS_.SHEET_NAMES.EVENTS, SHEET_HEADERS_.Events);
  bumpCacheEpoch_();
  return { ok: true, spreadsheet_id: ss.getId() };
}

function createDailyCleanupTriggerInternal_() {
  const triggers = ScriptApp.getProjectTriggers();
  for (let i = 0; i < triggers.length; i++) {
    if (triggers[i].getHandlerFunction() === 'backupAndCleanupExpiredData') {
      ScriptApp.deleteTrigger(triggers[i]);
    }
  }
  ScriptApp.newTrigger('backupAndCleanupExpiredData')
    .timeBased()
    .everyDays(1)
    .atHour(3)
    .create();
  return { ok: true };
}

function rewriteSheetRows_(sheet, headers, serializedRows) {
  const lastRow = sheet.getLastRow();
  if (lastRow > 1) {
    sheet.getRange(2, 1, lastRow - 1, headers.length).clearContent();
  }
  if (serializedRows.length > 0) {
    const range = sheet.getRange(2, 1, serializedRows.length, headers.length);
    range.setNumberFormat('@');
    range.setValues(serializedRows);
  }
}

function backupAndCleanupExpiredDataInternal_() {
  const cfg = getSystemHealthConfig_();
  const retentionMs = cfg.retentionDays * 86400000;
  const cutoffMs = Date.now() - retentionMs;

  const lockResult = withScriptLock_(25000, function() {
    const ss = openSpreadsheet_();
    const msgSheet = getSheetOrThrow_(ss, CONFIG_CONSTANTS_.SHEET_NAMES.MESSAGES);
    const linkSheet = getSheetOrThrow_(ss, CONFIG_CONSTANTS_.SHEET_NAMES.LINKS);
    const eventSheet = getSheetOrThrow_(ss, CONFIG_CONSTANTS_.SHEET_NAMES.EVENTS);

    const messages = readAllMessages_(ss);
    const links = readAllLinks_(ss);
    const events = readAllEvents_(ss);

    const expiredMsgIds = {};
    const keptMessages = [];
    const expiredMessages = [];

    for (let i = 0; i < messages.length; i++) {
      const m = messages[i];
      const refIso = m.sent_at || m.created_at;
      const refMs = Date.parse(refIso);
      if (!Number.isNaN(refMs) && refMs < cutoffMs) {
        expiredMsgIds[m.message_id] = true;
        expiredMessages.push(m);
      } else {
        keptMessages.push(m);
      }
    }

    const keptLinks = [];
    const expiredLinks = [];
    for (let i = 0; i < links.length; i++) {
      const l = links[i];
      if (expiredMsgIds[l.message_id]) {
        expiredLinks.push(l);
      } else {
        keptLinks.push(l);
      }
    }

    const keptEvents = [];
    const expiredEvents = [];
    for (let i = 0; i < events.length; i++) {
      const ev = events[i];
      const obsMs = Date.parse(ev.observed_at || ev.received_at);
      if (expiredMsgIds[ev.message_id] || (!Number.isNaN(obsMs) && obsMs < cutoffMs)) {
        expiredEvents.push(ev);
      } else {
        keptEvents.push(ev);
      }
    }

    let backupSpreadsheetId = null;
    if (expiredMessages.length > 0 || expiredLinks.length > 0 || expiredEvents.length > 0) {
      const backupName = 'MailTracker_Backup_' + formatJstYmd_(Date.now());
      const backupSs = SpreadsheetApp.create(backupName);
      backupSpreadsheetId = backupSs.getId();

      const bMsg = ensureSheetWithHeaders_(backupSs, CONFIG_CONSTANTS_.SHEET_NAMES.MESSAGES, SHEET_HEADERS_.Messages);
      const bLink = ensureSheetWithHeaders_(backupSs, CONFIG_CONSTANTS_.SHEET_NAMES.LINKS, SHEET_HEADERS_.Links);
      const bEv = ensureSheetWithHeaders_(backupSs, CONFIG_CONSTANTS_.SHEET_NAMES.EVENTS, SHEET_HEADERS_.Events);

      if (expiredMessages.length > 0) {
        appendRows_(bMsg, expiredMessages.map(serializeMessageRow_), SHEET_HEADERS_.Messages.length);
      }
      if (expiredLinks.length > 0) {
        appendRows_(bLink, expiredLinks.map(serializeLinkRow_), SHEET_HEADERS_.Links.length);
      }
      if (expiredEvents.length > 0) {
        appendRows_(bEv, expiredEvents.map(serializeEventRow_), SHEET_HEADERS_.Events.length);
      }

      rewriteSheetRows_(msgSheet, SHEET_HEADERS_.Messages, keptMessages.map(serializeMessageRow_));
      rewriteSheetRows_(linkSheet, SHEET_HEADERS_.Links, keptLinks.map(serializeLinkRow_));
      rewriteSheetRows_(eventSheet, SHEET_HEADERS_.Events, keptEvents.map(serializeEventRow_));
      bumpCacheEpoch_();
    }

    return {
      ok: true,
      deleted_messages: expiredMessages.length,
      deleted_links: expiredLinks.length,
      deleted_events: expiredEvents.length,
      backup_spreadsheet_id: backupSpreadsheetId
    };
  });

  if (!lockResult.locked) {
    return { ok: false, error: 'Lock timeout during cleanup' };
  }
  return lockResult.result;
}
