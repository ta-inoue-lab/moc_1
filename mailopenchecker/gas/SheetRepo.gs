/**
 * Spreadsheet data access layer with batch I/O, formula-injection escaping,
 * and ScriptLock concurrency control.
 */

const SHEET_HEADERS_ = {
  Messages: [
    'message_id',
    'request_id',
    'device_id',
    'created_at',
    'sender_email',
    'recipient_email',
    'subject',
    'status',
    'send_requested_at',
    'sent_at',
    'confirmed_at',
    'confirmation_source',
    'measurement_until',
    'excluded',
    'note',
    'updated_at',
    'preparation_hash'
  ],
  Links: [
    'link_id',
    'message_id',
    'destination_url',
    'created_at',
    'key_version'
  ],
  Events: [
    'event_id',
    'message_id',
    'link_id',
    'event_type',
    'observed_at',
    'received_at',
    'user_agent',
    'is_suspected_automation',
    'excluded',
    'exclusion_reason',
    'schema_version'
  ]
};

const SHEET_ESCAPE_PREFIX_ = '_esc:';

function encodeSheetText_(value) {
  if (value === null || value === undefined) return '';
  const str = String(value);
  if (str.length === 0) return '';
  if (str.indexOf(SHEET_ESCAPE_PREFIX_) === 0 || /^[=+\-@\t\r]/.test(str)) {
    return SHEET_ESCAPE_PREFIX_ + str;
  }
  return str;
}

function decodeSheetText_(value) {
  if (value === null || value === undefined) return '';
  const str = String(value);
  if (str.indexOf(SHEET_ESCAPE_PREFIX_) === 0) {
    return str.slice(SHEET_ESCAPE_PREFIX_.length);
  }
  return str;
}

function toBoolean_(value) {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'string') {
    const lower = value.trim().toLowerCase();
    return lower === 'true' || lower === '1';
  }
  return Boolean(value);
}

function openSpreadsheet_() {
  const spreadsheetId = getScriptProp_('SPREADSHEET_ID');
  if (!spreadsheetId) {
    throw new Error('SPREADSHEET_ID is not configured in Script Properties');
  }
  return SpreadsheetApp.openById(spreadsheetId);
}

function ensureSheetWithHeaders_(ss, sheetName, headers) {
  let sheet = ss.getSheetByName(sheetName);
  if (!sheet) {
    sheet = ss.insertSheet(sheetName);
  }
  const lastRow = sheet.getLastRow();
  if (lastRow === 0) {
    sheet.getRange(1, 1, 1, headers.length).setValues([headers]);
    sheet.setFrozenRows(1);
    sheet.getRange(1, 1, 1, headers.length).setFontWeight('bold');
  } else {
    const existing = sheet.getRange(1, 1, 1, headers.length).getValues()[0];
    const mismatch = headers.some(function(h, idx) { return existing[idx] !== h; });
    if (mismatch) {
      throw new Error('Header mismatch on sheet: ' + sheetName);
    }
  }
  return sheet;
}

function getSheetOrThrow_(ss, sheetName) {
  const sheet = ss.getSheetByName(sheetName);
  if (!sheet) {
    throw new Error('Sheet not found: ' + sheetName + '. Run initSpreadsheet() first.');
  }
  return sheet;
}

function withScriptLock_(timeoutMs, fn) {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(timeoutMs)) {
    return { locked: false, result: null };
  }
  try {
    return { locked: true, result: fn() };
  } finally {
    lock.releaseLock();
  }
}

function readAllRows_(sheet, headers, rowMapper) {
  const lastRow = sheet.getLastRow();
  if (lastRow <= 1) {
    return [];
  }
  const values = sheet.getRange(2, 1, lastRow - 1, headers.length).getValues();
  const records = [];
  for (let i = 0; i < values.length; i++) {
    const row = values[i];
    if (!row[0]) continue;
    records.push(rowMapper(row, i + 2)); // 1-based sheet row number
  }
  return records;
}

function mapMessageRow_(row, rowNumber) {
  return {
    _row: rowNumber,
    message_id: decodeSheetText_(row[0]),
    request_id: decodeSheetText_(row[1]),
    device_id: decodeSheetText_(row[2]),
    created_at: decodeSheetText_(row[3]),
    sender_email: decodeSheetText_(row[4]),
    recipient_email: decodeSheetText_(row[5]),
    subject: decodeSheetText_(row[6]),
    status: decodeSheetText_(row[7]),
    send_requested_at: decodeSheetText_(row[8]),
    sent_at: decodeSheetText_(row[9]),
    confirmed_at: decodeSheetText_(row[10]),
    confirmation_source: decodeSheetText_(row[11]),
    measurement_until: decodeSheetText_(row[12]),
    excluded: toBoolean_(row[13]),
    note: decodeSheetText_(row[14]),
    updated_at: decodeSheetText_(row[15]),
    preparation_hash: decodeSheetText_(row[16])
  };
}

function serializeMessageRow_(msg) {
  return [
    encodeSheetText_(msg.message_id),
    encodeSheetText_(msg.request_id),
    encodeSheetText_(msg.device_id),
    encodeSheetText_(msg.created_at),
    encodeSheetText_(msg.sender_email),
    encodeSheetText_(msg.recipient_email),
    encodeSheetText_(msg.subject),
    encodeSheetText_(msg.status),
    encodeSheetText_(msg.send_requested_at),
    encodeSheetText_(msg.sent_at),
    encodeSheetText_(msg.confirmed_at),
    encodeSheetText_(msg.confirmation_source),
    encodeSheetText_(msg.measurement_until),
    Boolean(msg.excluded),
    encodeSheetText_(msg.note),
    encodeSheetText_(msg.updated_at),
    encodeSheetText_(msg.preparation_hash)
  ];
}

function mapLinkRow_(row, rowNumber) {
  return {
    _row: rowNumber,
    link_id: decodeSheetText_(row[0]),
    message_id: decodeSheetText_(row[1]),
    destination_url: decodeSheetText_(row[2]),
    created_at: decodeSheetText_(row[3]),
    key_version: decodeSheetText_(row[4])
  };
}

function serializeLinkRow_(link) {
  return [
    encodeSheetText_(link.link_id),
    encodeSheetText_(link.message_id),
    encodeSheetText_(link.destination_url),
    encodeSheetText_(link.created_at),
    encodeSheetText_(link.key_version)
  ];
}

function mapEventRow_(row, rowNumber) {
  return {
    _row: rowNumber,
    event_id: decodeSheetText_(row[0]),
    message_id: decodeSheetText_(row[1]),
    link_id: decodeSheetText_(row[2]),
    event_type: decodeSheetText_(row[3]),
    observed_at: decodeSheetText_(row[4]),
    received_at: decodeSheetText_(row[5]),
    user_agent: decodeSheetText_(row[6]),
    is_suspected_automation: toBoolean_(row[7]),
    excluded: toBoolean_(row[8]),
    exclusion_reason: decodeSheetText_(row[9]),
    schema_version: Number(row[10] || 1)
  };
}

function serializeEventRow_(ev) {
  return [
    encodeSheetText_(ev.event_id),
    encodeSheetText_(ev.message_id),
    encodeSheetText_(ev.link_id),
    encodeSheetText_(ev.event_type),
    encodeSheetText_(ev.observed_at),
    encodeSheetText_(ev.received_at),
    encodeSheetText_(ev.user_agent),
    Boolean(ev.is_suspected_automation),
    Boolean(ev.excluded),
    encodeSheetText_(ev.exclusion_reason),
    Number(ev.schema_version || 1)
  ];
}

function appendRows_(sheet, serializedRows, headersLen) {
  if (!serializedRows || serializedRows.length === 0) return;
  const startRow = sheet.getLastRow() + 1;
  const range = sheet.getRange(startRow, 1, serializedRows.length, headersLen);
  range.setNumberFormat('@');
  range.setValues(serializedRows);
}

function updateRow_(sheet, rowNumber, serializedRow, headersLen) {
  const range = sheet.getRange(rowNumber, 1, 1, headersLen);
  range.setNumberFormat('@');
  range.setValues([serializedRow]);
}

function readAllMessages_(ss) {
  const sheet = getSheetOrThrow_(ss, CONFIG_CONSTANTS_.SHEET_NAMES.MESSAGES);
  return readAllRows_(sheet, SHEET_HEADERS_.Messages, mapMessageRow_);
}

function readAllLinks_(ss) {
  const sheet = getSheetOrThrow_(ss, CONFIG_CONSTANTS_.SHEET_NAMES.LINKS);
  return readAllRows_(sheet, SHEET_HEADERS_.Links, mapLinkRow_);
}

function readAllEvents_(ss) {
  const sheet = getSheetOrThrow_(ss, CONFIG_CONSTANTS_.SHEET_NAMES.EVENTS);
  return readAllRows_(sheet, SHEET_HEADERS_.Events, mapEventRow_);
}

function findMessageById_(ss, messageId) {
  const all = readAllMessages_(ss);
  for (let i = 0; i < all.length; i++) {
    if (all[i].message_id === messageId) return all[i];
  }
  return null;
}

function findMessageByRequestId_(ss, requestId) {
  const all = readAllMessages_(ss);
  for (let i = 0; i < all.length; i++) {
    if (all[i].request_id === requestId) return all[i];
  }
  return null;
}

function findLinksByMessageId_(ss, messageId) {
  const all = readAllLinks_(ss);
  return all.filter(function(l) { return l.message_id === messageId; });
}

function findEventById_(ss, eventId) {
  const all = readAllEvents_(ss);
  for (let i = 0; i < all.length; i++) {
    if (all[i].event_id === eventId) return all[i];
  }
  return null;
}
