/**
 * カード利用通知・返金通知メールを1日1回読み取り、収支管理アプリの受け取り口へ送信するスクリプト。
 *
 * - 差出人・件名・送信先URL・秘密鍵はすべて「スクリプトプロパティ」で設定する（コードには書かない）。
 * - メール本文・氏名・カード番号・差出人アドレスは送信もログ出力もしない。
 * - Gmail の読み取りには Gmail 拡張サービス（Gmail API v1）を使い、権限は gmail.readonly のみに絞る。
 *   （https://mail.google.com/ へ権限を広げない）
 */

var DEFAULT_DAILY_DAYS = 14;
var DEFAULT_INITIAL_DAYS = 35;
var DEFAULT_GENERIC_MERCHANTS = '国内加盟店,海外加盟店';
var MAX_ITEMS_PER_POST = 100;
var MAX_UNPARSED_PER_POST = 100;

var REQUIRED_SEND_PROPS = ['INGEST_URL', 'INGEST_API_KEY'];
var REQUIRED_CARD_PROPS = [
  'CARD1_FROM',
  'CARD1_SUBJECT_REGULAR',
  'CARD1_SUBJECT_ARRIVAL',
  'CARD2_FROM',
  'CARD2_SUBJECT_PRELIM',
  'CARD2_SUBJECT_CONFIRMED',
  'CARD2_SUBJECT_REFUND',
];

/** 毎日の自動実行エントリポイント（時間主導トリガーに登録する関数） */
function runDailyIngest() {
  var props = PropertiesService.getScriptProperties();
  validateRequiredProps_(props, true);
  var cfg = loadConfig_(props);
  validateIngestUrl_(cfg.ingestUrl);

  var isInitial = props.getProperty('INITIAL_BACKFILL_DONE') !== 'true';
  var days = isInitial ? cfg.initialDays : cfg.dailyDays;

  var collected = collectNotifications_(cfg, days, new Date());
  var result = sendCollected_(cfg, collected);

  if (isInitial) {
    props.setProperty('INITIAL_BACKFILL_DONE', 'true');
  }
  logSummary_('runDailyIngest', days, collected, result);
  return result;
}

/**
 * 試験用のドライラン関数。アプリへは一切送信せず、読み取り件数だけをログに出す。
 * INGEST_URL と INGEST_API_KEY が空でも動作する。
 * 本文・店名・金額・鍵・差出人・件名原文は一切ログに出さない。
 */
function testDryRun() {
  var props = PropertiesService.getScriptProperties();
  validateRequiredProps_(props, false);
  var cfg = loadConfig_(props);
  var days = cfg.dailyDays;
  var collected = collectNotifications_(cfg, days, new Date());
  logSummary_('testDryRun', days, collected, null);
  return collected.stats;
}

/** 毎日午前7時台（日本時間）に runDailyIngest を実行するトリガーを1件だけ登録する。 */
function installDailyTrigger() {
  var triggers = ScriptApp.getProjectTriggers();
  for (var i = 0; i < triggers.length; i++) {
    if (triggers[i].getHandlerFunction() === 'runDailyIngest') {
      ScriptApp.deleteTrigger(triggers[i]);
    }
  }
  ScriptApp.newTrigger('runDailyIngest')
    .timeBased()
    .everyDays(1)
    .atHour(7)
    .inTimezone('Asia/Tokyo')
    .create();
  Logger.log('Installed daily trigger for runDailyIngest (07:00-08:00 JST).');
}

// ---------- 設定読み込み・必須項目チェック ----------

function validateRequiredProps_(props, requireSend) {
  var required = requireSend ? REQUIRED_SEND_PROPS.concat(REQUIRED_CARD_PROPS) : REQUIRED_CARD_PROPS.slice();
  var missing = [];
  for (var i = 0; i < required.length; i++) {
    var key = required[i];
    var val = (props.getProperty(key) || '').trim();
    if (!val) {
      missing.push(key);
    }
  }
  if (missing.length > 0) {
    throw new Error('Missing required Script Properties: ' + missing.join(', '));
  }
}

function validateIngestUrl_(url) {
  var s = String(url || '').trim();
  if (!/^https:\/\/\S+$/.test(s)) {
    throw new Error('INGEST_URL must start with https://');
  }
}

function splitCsvProp_(raw) {
  if (!raw) return [];
  return String(raw)
    .split(',')
    .map(function (s) {
      return s.trim();
    })
    .filter(function (s) {
      return s.length > 0;
    });
}

function loadConfig_(props) {
  var get = function (k) {
    return (props.getProperty(k) || '').trim();
  };
  var dailyDays = Number(get('DAILY_LOOKBACK_DAYS')) || DEFAULT_DAILY_DAYS;
  var initialDays = Number(get('INITIAL_LOOKBACK_DAYS')) || DEFAULT_INITIAL_DAYS;
  var sharedSuspects = splitCsvProp_(get('SUSPECT_SUBJECT_KEYWORDS'));

  return {
    ingestUrl: get('INGEST_URL'),
    ingestKey: get('INGEST_API_KEY'),
    dailyDays: dailyDays,
    initialDays: initialDays,
    card1: {
      cardKey: get('CARD1_KEY') || 'card_1',
      fromList: splitCsvProp_(get('CARD1_FROM')).map(function (s) {
        return s.toLowerCase();
      }),
      subjectRegular: get('CARD1_SUBJECT_REGULAR'),
      subjectArrival: get('CARD1_SUBJECT_ARRIVAL'),
      excludeSubjects: splitCsvProp_(get('CARD1_EXCLUDE_SUBJECTS')),
      suspectSubjects: sharedSuspects.concat(splitCsvProp_(get('CARD1_SUSPECT_SUBJECT_KEYWORDS'))),
    },
    card2: {
      cardKey: get('CARD2_KEY') || 'card_2',
      fromList: splitCsvProp_(get('CARD2_FROM')).map(function (s) {
        return s.toLowerCase();
      }),
      subjectPrelim: get('CARD2_SUBJECT_PRELIM'),
      subjectConfirmed: get('CARD2_SUBJECT_CONFIRMED'),
      subjectRefund: get('CARD2_SUBJECT_REFUND'),
      excludeSubjects: splitCsvProp_(get('CARD2_EXCLUDE_SUBJECTS')),
      suspectSubjects: sharedSuspects.concat(splitCsvProp_(get('CARD2_SUSPECT_SUBJECT_KEYWORDS'))),
      genericMerchants: splitCsvProp_(get('CARD2_GENERIC_MERCHANTS') || DEFAULT_GENERIC_MERCHANTS).map(normalizeText_),
    },
  };
}

// ---------- 文字列・日付・金額・ハッシュ ----------

function normalizeText_(s) {
  return String(s || '')
    .normalize('NFKC')
    .replace(/[\s\u3000]+/g, ' ')
    .trim();
}

function normalizeSubject_(s) {
  return normalizeText_(s).toLowerCase();
}

function extractEmailAddress_(fromHeader) {
  var raw = String(fromHeader || '').trim();
  var m = /<([^<>]+)>/.exec(raw);
  return (m ? m[1] : raw).trim().toLowerCase();
}

function pad2_(n) {
  return n < 10 ? '0' + n : String(n);
}

function formatJstDate_(dateObj) {
  var jstMs = dateObj.getTime() + 9 * 60 * 60 * 1000;
  var d = new Date(jstMs);
  return d.getUTCFullYear() + '-' + pad2_(d.getUTCMonth() + 1) + '-' + pad2_(d.getUTCDate());
}

function parseYmdText_(s) {
  var norm = normalizeText_(s);
  var m = /^(\d{4})[\/.\-年](\d{1,2})[\/.\-月](\d{1,2})日?(?:\s|$)/.exec(norm);
  if (!m) return null;
  var y = Number(m[1]);
  var mo = Number(m[2]);
  var d = Number(m[3]);
  var dt = new Date(Date.UTC(y, mo - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d) return null;
  return y + '-' + pad2_(mo) + '-' + pad2_(d);
}

function parseSignedYen_(s) {
  var norm = normalizeText_(s).replace(/[−―ー‐]/g, '-');
  var m = /^(-)?\s*¥?\s*([0-9][0-9,]*)\s*円?$/.exec(norm);
  if (!m) return null;
  var amount = Number(m[2].replace(/,/g, ''));
  if (!Number.isInteger(amount) || amount <= 0) return null;
  return { negative: Boolean(m[1]), amount: amount };
}

function sanitizeMerchant_(s) {
  var cleaned = String(s || '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/[\s\u3000]+/g, ' ')
    .trim();
  if (cleaned.length > 100) cleaned = cleaned.slice(0, 100);
  // カード番号に似た13〜19桁の連続数字が含まれる場合は送らない
  if (/(?:\d[\s-]*){13,19}/.test(cleaned)) return null;
  return cleaned;
}

function sha256Hex_(text) {
  var bytes = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, String(text), Utilities.Charset.UTF_8);
  var out = '';
  for (var i = 0; i < bytes.length; i++) {
    var v = bytes[i] < 0 ? bytes[i] + 256 : bytes[i];
    out += (v < 16 ? '0' : '') + v.toString(16);
  }
  return out;
}

// ---------- Gmail API v1 メッセージ解析ヘルパー ----------

function getHeaderValue_(headers, targetName) {
  if (!headers || !headers.length) return '';
  var lower = String(targetName).toLowerCase();
  for (var i = 0; i < headers.length; i++) {
    if (headers[i] && String(headers[i].name || '').toLowerCase() === lower) {
      return String(headers[i].value || '');
    }
  }
  return '';
}

function decodeBase64UrlUtf8_(data) {
  if (!data) return '';
  if (Array.isArray(data) || (typeof data === 'object' && typeof data.length === 'number')) {
    if (data.length === 0) return '';
    return Utilities.newBlob(data).getDataAsString('UTF-8');
  }
  var cleaned = String(data).replace(/\s+/g, '').replace(/\+/g, '-').replace(/\//g, '_');
  if (!cleaned) return '';
  var bytes = Utilities.base64DecodeWebSafe(cleaned);
  return Utilities.newBlob(bytes).getDataAsString('UTF-8');
}

function stripHtmlTags_(html) {
  return String(html || '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(?:p|div|tr|li)>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"');
}

function extractPlainBodyFromPayload_(payload) {
  if (!payload) return '';
  var plainParts = [];
  var htmlParts = [];

  var walk = function (part) {
    if (!part) return;
    var mime = String(part.mimeType || '').toLowerCase();
    if (part.body && part.body.data) {
      var decoded = decodeBase64UrlUtf8_(part.body.data);
      if (decoded) {
        if (mime === 'text/plain') {
          plainParts.push(decoded);
        } else if (mime === 'text/html') {
          htmlParts.push(decoded);
        } else if (!part.parts && mime === '') {
          plainParts.push(decoded);
        }
      }
    }
    if (part.parts && part.parts.length) {
      for (var i = 0; i < part.parts.length; i++) {
        walk(part.parts[i]);
      }
    }
  };

  walk(payload);
  if (plainParts.length > 0) return plainParts.join('\n');
  if (htmlParts.length > 0) return stripHtmlTags_(htmlParts.join('\n'));
  return '';
}

function extractMessageInfo_(apiMessage) {
  var payload = apiMessage && apiMessage.payload ? apiMessage.payload : {};
  var headers = payload.headers || [];
  var internalMs = Number(apiMessage && apiMessage.internalDate);
  var dateObj = Number.isFinite(internalMs) && internalMs > 0 ? new Date(internalMs) : new Date(getHeaderValue_(headers, 'Date'));
  return {
    id: String((apiMessage && apiMessage.id) || ''),
    from: getHeaderValue_(headers, 'From'),
    subject: getHeaderValue_(headers, 'Subject'),
    date: dateObj,
    body: extractPlainBodyFromPayload_(payload),
  };
}

// ---------- 書式パーサ（推測せず一致しないものは unparsed） ----------

function matchSubjectExactOrNorm_(subject, configured) {
  if (!configured) return false;
  return normalizeSubject_(subject) === normalizeSubject_(configured);
}

function containsAnyKeyword_(subject, keywords) {
  var norm = normalizeSubject_(subject);
  for (var i = 0; i < keywords.length; i++) {
    var kw = normalizeSubject_(keywords[i]);
    if (kw && norm.indexOf(kw) >= 0) return true;
  }
  return false;
}

/**
 * card_1 の通常利用（1通1件）を読む。
 * 【ご利用日時(日本時間)】 / 【ご利用金額】 / 【ご利用先】
 */
function parseCard1Regular_(body) {
  var text = String(body || '');
  var dateMatch = /【\s*ご利用日時(?:\s*[\(（]日本時間[\)）])?\s*】[\s\u3000]*([^\r\n]+)/.exec(text);
  var amountMatch = /【\s*ご利用金額\s*】[\s\u3000]*([^\r\n]+)/.exec(text);
  var merchantMatch = /【\s*ご利用先\s*】[\s\u3000]*([^\r\n]+)/.exec(text);

  if (!dateMatch || !amountMatch || !merchantMatch) {
    return { ok: false, reason: 'card1_regular_missing_field' };
  }
  var date = parseYmdText_(dateMatch[1]);
  var yen = parseSignedYen_(amountMatch[1]);
  var merchant = sanitizeMerchant_(merchantMatch[1]);
  if (!date || !yen || merchant === null || merchant === '') {
    return { ok: false, reason: 'card1_regular_invalid_value' };
  }
  return {
    ok: true,
    items: [
      {
        date: date,
        amount: yen.amount,
        type: yen.negative ? 'refund' : 'use',
        merchant: merchant,
        stage: 'confirmed',
      },
    ],
  };
}

/**
 * card_1 の売上到着分（1通に1件または複数件）を読む。
 * ◆ご利用１ / ◆ご利用２ ... ごとに 【ご利用日】 / 【ご利用金額】 / 【ご利用先】 を抽出する。
 * 読めないブロックが1つでもあれば推測せずメール全体を unparsed とする。
 */
function parseCard1Arrival_(body) {
  var text = String(body || '');
  var markerRe = /◆\s*ご利用\s*[０-９0-9]+/g;
  var indices = [];
  var m;
  while ((m = markerRe.exec(text)) !== null) {
    indices.push(m.index);
  }
  if (indices.length === 0) {
    return { ok: false, reason: 'card1_arrival_no_blocks' };
  }

  var items = [];
  for (var i = 0; i < indices.length; i++) {
    var start = indices[i];
    var end = i + 1 < indices.length ? indices[i + 1] : text.length;
    var block = text.slice(start, end);
    var dateMatch = /【\s*ご利用日(?:時(?:\s*[\(（]日本時間[\)）])?)?\s*】[\s\u3000]*([^\r\n]+)/.exec(block);
    var amountMatch = /【\s*ご利用金額\s*】[\s\u3000]*([^\r\n]+)/.exec(block);
    var merchantMatch = /【\s*ご利用先\s*】[\s\u3000]*([^\r\n]+)/.exec(block);
    if (!dateMatch || !amountMatch || !merchantMatch) {
      return { ok: false, reason: 'card1_arrival_block_missing_field' };
    }
    var date = parseYmdText_(dateMatch[1]);
    var yen = parseSignedYen_(amountMatch[1]);
    var merchant = sanitizeMerchant_(merchantMatch[1]);
    if (!date || !yen || merchant === null || merchant === '') {
      return { ok: false, reason: 'card1_arrival_block_invalid_value' };
    }
    items.push({
      date: date,
      amount: yen.amount,
      type: yen.negative ? 'refund' : 'use',
      merchant: merchant,
      stage: 'confirmed',
    });
  }
  return { ok: true, items: items };
}

/**
 * card_2 の速報／確報／返金を読む。
 * ・ 利用日時 / ・ 利用日 / ・ 利用金額 / ・ 利用加盟店
 */
function parseCard2_(body, mode, genericMerchants) {
  var text = String(body || '');
  var dateRe =
    mode === 'prelim'
      ? /[・･][\s\u3000]*利用日時[\s\u3000]*[：:][\s\u3000]*([^\r\n]+)/
      : /[・･][\s\u3000]*利用日時?[\s\u3000]*[：:][\s\u3000]*([^\r\n]+)/;
  var amountRe = /[・･][\s\u3000]*利用金額[\s\u3000]*[：:][\s\u3000]*([^\r\n]+)/;
  var merchantRe = /[・･][\s\u3000]*利用加盟店[\s\u3000]*[：:][\s\u3000]*([^\r\n]+)/;

  var dateMatch = dateRe.exec(text);
  var amountMatch = amountRe.exec(text);
  var merchantMatch = merchantRe.exec(text);
  if (!dateMatch || !amountMatch || !merchantMatch) {
    return { ok: false, reason: 'card2_missing_field' };
  }

  var date = parseYmdText_(dateMatch[1]);
  var yen = parseSignedYen_(amountMatch[1]);
  var merchant = sanitizeMerchant_(merchantMatch[1]);
  if (!date || !yen || merchant === null) {
    return { ok: false, reason: 'card2_invalid_value' };
  }

  // 利用通知（速報・確報）でマイナス金額が来た場合は推測せず unparsed
  if ((mode === 'prelim' || mode === 'confirmed') && yen.negative) {
    return { ok: false, reason: 'card2_unexpected_negative_amount' };
  }

  // 汎用表記（例: 国内加盟店・海外加盟店）は店名として扱わない
  var normMerchant = normalizeText_(merchant);
  if (genericMerchants.indexOf(normMerchant) >= 0) {
    merchant = '';
  }

  return {
    ok: true,
    items: [
      {
        date: date,
        amount: yen.amount,
        type: mode === 'refund' ? 'refund' : 'use',
        merchant: merchant,
        stage: mode === 'prelim' ? 'preliminary' : 'confirmed',
      },
    ],
  };
}

/** メッセージ1通を差出人・件名・本文で分類して抽出する（メール単位）。 */
function parseSingleMessage_(msgInfo, cfg) {
  var fromEmail = extractEmailAddress_(msgInfo.from);
  var subject = String(msgInfo.subject || '');

  // card_1 判定
  if (cfg.card1.fromList.indexOf(fromEmail) >= 0) {
    if (containsAnyKeyword_(subject, cfg.card1.excludeSubjects)) {
      return { status: 'ignored' };
    }
    var c1Parsed = null;
    if (matchSubjectExactOrNorm_(subject, cfg.card1.subjectRegular)) {
      c1Parsed = parseCard1Regular_(msgInfo.body);
    } else if (matchSubjectExactOrNorm_(subject, cfg.card1.subjectArrival)) {
      c1Parsed = parseCard1Arrival_(msgInfo.body);
    } else if (containsAnyKeyword_(subject, cfg.card1.suspectSubjects)) {
      c1Parsed = { ok: false, reason: 'unknown_subject' };
    } else {
      return { status: 'ignored' };
    }
    return buildMessageOutcome_(cfg.card1.cardKey, msgInfo, c1Parsed);
  }

  // card_2 判定
  if (cfg.card2.fromList.indexOf(fromEmail) >= 0) {
    if (containsAnyKeyword_(subject, cfg.card2.excludeSubjects)) {
      return { status: 'ignored' };
    }
    var c2Parsed = null;
    if (matchSubjectExactOrNorm_(subject, cfg.card2.subjectPrelim)) {
      c2Parsed = parseCard2_(msgInfo.body, 'prelim', cfg.card2.genericMerchants);
    } else if (matchSubjectExactOrNorm_(subject, cfg.card2.subjectConfirmed)) {
      c2Parsed = parseCard2_(msgInfo.body, 'confirmed', cfg.card2.genericMerchants);
    } else if (matchSubjectExactOrNorm_(subject, cfg.card2.subjectRefund)) {
      c2Parsed = parseCard2_(msgInfo.body, 'refund', cfg.card2.genericMerchants);
    } else if (containsAnyKeyword_(subject, cfg.card2.suspectSubjects)) {
      c2Parsed = { ok: false, reason: 'unknown_subject' };
    } else {
      return { status: 'ignored' };
    }
    return buildMessageOutcome_(cfg.card2.cardKey, msgInfo, c2Parsed);
  }

  return { status: 'ignored' };
}

function buildMessageOutcome_(cardKey, msgInfo, parsed) {
  var hash = sha256Hex_(msgInfo.id);
  var receivedDate = formatJstDate_(msgInfo.date);
  if (!parsed.ok) {
    return {
      status: 'unparsed',
      unparsedItem: {
        cardKey: cardKey,
        messageIdHash: hash,
        receivedDate: receivedDate,
        reason: parsed.reason,
      },
    };
  }
  var out = [];
  for (var i = 0; i < parsed.items.length; i++) {
    var it = parsed.items[i];
    out.push({
      cardKey: cardKey,
      date: it.date,
      receivedDate: receivedDate,
      amount: it.amount,
      type: it.type,
      merchant: it.merchant,
      stage: it.stage,
      messageIdHash: hash,
      itemIndex: i,
    });
  }
  return { status: 'parsed', cardKey: cardKey, items: out };
}

// ---------- Gmail API v1（gmail.readonly のみ）によるメール検索・収集 ----------

function buildSearchQuery_(cfg, days) {
  var froms = [];
  for (var i = 0; i < cfg.card1.fromList.length; i++) froms.push('from:' + cfg.card1.fromList[i]);
  for (var j = 0; j < cfg.card2.fromList.length; j++) froms.push('from:' + cfg.card2.fromList[j]);
  if (froms.length === 0) return null;
  return '(' + froms.join(' OR ') + ') newer_than:' + days + 'd';
}

function collectNotifications_(cfg, days, nowDate) {
  var query = buildSearchQuery_(cfg, days);
  var items = [];
  var unparsedItems = [];
  var stats = {
    scannedMessages: 0,
    ignoredMessages: 0,
    parsedMessages: 0,
    unparsedMessages: 0,
    byCard: {},
  };

  if (!query) {
    return { runAt: nowDate.toISOString(), items: items, unparsedItems: unparsedItems, stats: stats };
  }

  var cutoffMs = nowDate.getTime() - days * 24 * 60 * 60 * 1000;
  var seenMsgIds = {};
  var pageToken = null;

  while (true) {
    var listOpts = { q: query, maxResults: 100 };
    if (pageToken) listOpts.pageToken = pageToken;

    var res = Gmail.Users.Messages.list('me', listOpts);
    var refs = res && res.messages ? res.messages : [];
    for (var i = 0; i < refs.length; i++) {
      var msgId = refs[i] && refs[i].id;
      if (!msgId || seenMsgIds[msgId]) continue;
      seenMsgIds[msgId] = true;

      var fullMsg = Gmail.Users.Messages.get('me', msgId, { format: 'full' });
      var msgInfo = extractMessageInfo_(fullMsg);
      if (!msgInfo.date || Number.isNaN(msgInfo.date.getTime()) || msgInfo.date.getTime() < cutoffMs) {
        continue;
      }

      stats.scannedMessages += 1;
      var outcome = parseSingleMessage_(msgInfo, cfg);

      if (outcome.status === 'ignored') {
        stats.ignoredMessages += 1;
      } else if (outcome.status === 'unparsed') {
        stats.unparsedMessages += 1;
        unparsedItems.push(outcome.unparsedItem);
        bumpCardStats_(stats.byCard, outcome.unparsedItem.cardKey, 'unparsed', 1);
      } else if (outcome.status === 'parsed') {
        stats.parsedMessages += 1;
        for (var k = 0; k < outcome.items.length; k++) {
          var item = outcome.items[k];
          items.push(item);
          var bucket = item.type === 'refund' ? 'refund' : item.stage === 'preliminary' ? 'preliminary' : 'confirmed';
          bumpCardStats_(stats.byCard, item.cardKey, bucket, 1);
        }
      }
    }

    if (!res || !res.nextPageToken) break;
    pageToken = res.nextPageToken;
  }

  return {
    runAt: nowDate.toISOString(),
    items: items,
    unparsedItems: unparsedItems,
    stats: stats,
  };
}

function bumpCardStats_(byCard, cardKey, field, delta) {
  if (!byCard[cardKey]) {
    byCard[cardKey] = { preliminary: 0, confirmed: 0, refund: 0, unparsed: 0 };
  }
  byCard[cardKey][field] += delta;
}

// ---------- 送信（HTTPS 必須・リダイレクト抑止・100件ずつ分割送信・0件ハートビート） ----------

function sendCollected_(cfg, collected) {
  if (!cfg.ingestUrl || !cfg.ingestKey) {
    var missing = [];
    if (!cfg.ingestUrl) missing.push('INGEST_URL');
    if (!cfg.ingestKey) missing.push('INGEST_API_KEY');
    throw new Error('Missing required Script Properties: ' + missing.join(', '));
  }
  validateIngestUrl_(cfg.ingestUrl);

  var batches = [];
  var itemOffset = 0;
  var unparsedOffset = 0;

  while (
    batches.length === 0 ||
    itemOffset < collected.items.length ||
    unparsedOffset < collected.unparsedItems.length
  ) {
    var chunkItems = collected.items.slice(itemOffset, itemOffset + MAX_ITEMS_PER_POST);
    var chunkUnparsed = collected.unparsedItems.slice(unparsedOffset, unparsedOffset + MAX_UNPARSED_PER_POST);
    batches.push({
      runAt: collected.runAt,
      items: chunkItems,
      unparsedItems: chunkUnparsed,
    });
    itemOffset += chunkItems.length;
    unparsedOffset += chunkUnparsed.length;
  }

  var totals = { added: 0, merged: 0, skipped: 0, newUnparsed: 0, batches: batches.length };
  for (var i = 0; i < batches.length; i++) {
    var response = UrlFetchApp.fetch(cfg.ingestUrl, {
      method: 'post',
      contentType: 'application/json',
      headers: { 'X-Ingest-Key': cfg.ingestKey },
      payload: JSON.stringify(batches[i]),
      followRedirects: false,
      muteHttpExceptions: true,
    });
    var code = response.getResponseCode();
    if (code !== 200) {
      throw new Error('Ingest request failed with HTTP ' + code);
    }
    var json = JSON.parse(response.getContentText() || '{}');
    totals.added += Number(json.added || 0);
    totals.merged += Number(json.merged || 0);
    totals.skipped += Number(json.skipped || 0);
    totals.newUnparsed += Number(json.newUnparsed || 0);
  }
  return totals;
}

/** 件数のみを安全にログ出力する（本文・店名・金額・鍵・差出人・件名原文は出さない）。 */
function logSummary_(mode, days, collected, sendResult) {
  var payload = {
    mode: mode,
    lookbackDays: days,
    scannedMessages: collected.stats.scannedMessages,
    parsedMessages: collected.stats.parsedMessages,
    ignoredMessages: collected.stats.ignoredMessages,
    unparsedMessages: collected.stats.unparsedMessages,
    extractedItems: collected.items.length,
    byCard: collected.stats.byCard,
  };
  if (sendResult) {
    payload.sent = sendResult;
  }
  Logger.log(JSON.stringify(payload));
}
