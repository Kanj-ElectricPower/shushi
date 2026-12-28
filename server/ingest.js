import crypto from 'node:crypto';

const YMD_RE = /^\d{4}-\d{2}-\d{2}$/;
const CARD_KEY_RE = /^[a-z0-9_-]{1,64}$/;
const SHA256_RE = /^[0-9a-f]{64}$/;
const REASON_RE = /^[a-z0-9_]{1,40}$/;
const CARD_NUMBER_LIKE_RE = /(?:\d[\s-]*){13,19}/;

const ALLOWED_TOP_KEYS = new Set(['runAt', 'items', 'unparsedItems']);
const ALLOWED_ITEM_KEYS = new Set([
  'cardKey',
  'date',
  'receivedDate',
  'amount',
  'type',
  'merchant',
  'stage',
  'messageIdHash',
  'itemIndex',
]);
const ALLOWED_UNPARSED_KEYS = new Set(['cardKey', 'messageIdHash', 'receivedDate', 'reason']);

const MAX_ITEMS_PER_REQUEST = 100;
const MAX_UNPARSED_PER_REQUEST = 100;
const MERGE_WINDOW_DAYS = 14;
const UNPARSED_RETENTION_MS = 90 * 24 * 60 * 60 * 1000;

export function sha256Hex(text) {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

export function parseIngestConfig(env = process.env) {
  const keySha256 = (env.INGEST_KEY_SHA256 ?? '').trim().toLowerCase();
  const ownerUid = (env.OWNER_UID ?? '').trim();
  const mergeKeysRaw = (env.INGEST_MERGE_CARD_KEYS ?? 'card_2').trim();
  const mergeCardKeys = new Set(
    mergeKeysRaw
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
  );
  return {
    keySha256: SHA256_RE.test(keySha256) ? keySha256 : undefined,
    ownerUid: ownerUid || undefined,
    mergeCardKeys,
    configured: Boolean(SHA256_RE.test(keySha256) && ownerUid),
  };
}

export function verifyIngestKey(providedKey, expectedSha256) {
  if (typeof providedKey !== 'string' || !providedKey || !expectedSha256 || !SHA256_RE.test(expectedSha256)) {
    return false;
  }
  const actualBuf = Buffer.from(sha256Hex(providedKey), 'hex');
  const expectedBuf = Buffer.from(expectedSha256, 'hex');
  if (actualBuf.length !== expectedBuf.length) return false;
  return crypto.timingSafeEqual(actualBuf, expectedBuf);
}

function isValidYmd(s) {
  if (typeof s !== 'string' || !YMD_RE.test(s)) return false;
  const [y, m, d] = s.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

function daysDiffAbs(a, b) {
  const [ay, am, ad] = a.split('-').map(Number);
  const [by, bm, bd] = b.split('-').map(Number);
  const ta = Date.UTC(ay, am - 1, ad);
  const tb = Date.UTC(by, bm - 1, bd);
  return Math.round(Math.abs(ta - tb) / 86400000);
}

export function validateIngestPayload(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { ok: false, error: 'invalid_body' };
  }
  for (const key of Object.keys(body)) {
    if (!ALLOWED_TOP_KEYS.has(key)) {
      return { ok: false, error: `unexpected_field:${key}` };
    }
  }
  if (typeof body.runAt !== 'string' || body.runAt.length > 64 || Number.isNaN(Date.parse(body.runAt))) {
    return { ok: false, error: 'invalid_runAt' };
  }
  if (!Array.isArray(body.items) || body.items.length > MAX_ITEMS_PER_REQUEST) {
    return { ok: false, error: 'invalid_items' };
  }
  const unparsedRaw = body.unparsedItems ?? [];
  if (!Array.isArray(unparsedRaw) || unparsedRaw.length > MAX_UNPARSED_PER_REQUEST) {
    return { ok: false, error: 'invalid_unparsedItems' };
  }

  const items = [];
  for (let i = 0; i < body.items.length; i++) {
    const raw = body.items[i];
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return { ok: false, error: `invalid_item:${i}` };
    }
    for (const k of Object.keys(raw)) {
      if (!ALLOWED_ITEM_KEYS.has(k)) {
        return { ok: false, error: `unexpected_item_field:${k}` };
      }
    }
    if (typeof raw.cardKey !== 'string' || !CARD_KEY_RE.test(raw.cardKey)) {
      return { ok: false, error: `invalid_cardKey:${i}` };
    }
    if (!isValidYmd(raw.date)) {
      return { ok: false, error: `invalid_date:${i}` };
    }
    if (!isValidYmd(raw.receivedDate)) {
      return { ok: false, error: `invalid_receivedDate:${i}` };
    }
    if (typeof raw.amount !== 'number' || !Number.isInteger(raw.amount) || raw.amount <= 0 || raw.amount > 100_000_000) {
      return { ok: false, error: `invalid_amount:${i}` };
    }
    if (raw.type !== 'use' && raw.type !== 'refund') {
      return { ok: false, error: `invalid_type:${i}` };
    }
    if (raw.stage !== 'preliminary' && raw.stage !== 'confirmed') {
      return { ok: false, error: `invalid_stage:${i}` };
    }
    if (typeof raw.merchant !== 'string' || raw.merchant.length > 100) {
      return { ok: false, error: `invalid_merchant:${i}` };
    }
    if (CARD_NUMBER_LIKE_RE.test(raw.merchant)) {
      return { ok: false, error: `sensitive_pattern_in_merchant:${i}` };
    }
    if (typeof raw.messageIdHash !== 'string' || !SHA256_RE.test(raw.messageIdHash)) {
      return { ok: false, error: `invalid_messageIdHash:${i}` };
    }
    if (typeof raw.itemIndex !== 'number' || !Number.isInteger(raw.itemIndex) || raw.itemIndex < 0 || raw.itemIndex > 999) {
      return { ok: false, error: `invalid_itemIndex:${i}` };
    }
    items.push({
      cardKey: raw.cardKey,
      date: raw.date,
      receivedDate: raw.receivedDate,
      amount: raw.amount,
      type: raw.type,
      merchant: raw.merchant.trim(),
      stage: raw.stage,
      messageIdHash: raw.messageIdHash,
      itemIndex: raw.itemIndex,
    });
  }

  const unparsedItems = [];
  for (let i = 0; i < unparsedRaw.length; i++) {
    const raw = unparsedRaw[i];
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return { ok: false, error: `invalid_unparsed:${i}` };
    }
    for (const k of Object.keys(raw)) {
      if (!ALLOWED_UNPARSED_KEYS.has(k)) {
        return { ok: false, error: `unexpected_unparsed_field:${k}` };
      }
    }
    if (typeof raw.cardKey !== 'string' || !CARD_KEY_RE.test(raw.cardKey)) {
      return { ok: false, error: `invalid_unparsed_cardKey:${i}` };
    }
    if (typeof raw.messageIdHash !== 'string' || !SHA256_RE.test(raw.messageIdHash)) {
      return { ok: false, error: `invalid_unparsed_hash:${i}` };
    }
    if (!isValidYmd(raw.receivedDate)) {
      return { ok: false, error: `invalid_unparsed_receivedDate:${i}` };
    }
    const reason = raw.reason ?? 'parse_failed';
    if (typeof reason !== 'string' || !REASON_RE.test(reason)) {
      return { ok: false, error: `invalid_unparsed_reason:${i}` };
    }
    unparsedItems.push({
      cardKey: raw.cardKey,
      messageIdHash: raw.messageIdHash,
      receivedDate: raw.receivedDate,
      reason,
    });
  }

  return { ok: true, value: { runAt: body.runAt, items, unparsedItems } };
}

/**
 * サーバー側 Admin SDK には Firestore ルールが効かないため、
 * 受け取り口が pendingStatements と meta/ingest 以外へ一切読み書きできないことを構造的に強制するガード。
 */
export function assertAllowedIngestPath(path, ownerUid) {
  const pendingPrefix = `users/${ownerUid}/pendingStatements/`;
  const pendingCollection = `users/${ownerUid}/pendingStatements`;
  const metaIngest = `users/${ownerUid}/meta/ingest`;
  if (path === pendingCollection || path === metaIngest) return;
  if (path.startsWith(pendingPrefix)) {
    const docId = path.slice(pendingPrefix.length);
    if (docId && !docId.includes('/')) return;
  }
  throw new Error(`Forbidden ingest path access: ${path}`);
}

export function createScopedIngestStore(firestore, ownerUid) {
  if (!ownerUid) throw new Error('ownerUid is required');
  const pendingPath = `users/${ownerUid}/pendingStatements`;
  const metaPath = `users/${ownerUid}/meta/ingest`;

  return {
    async listPendingStatements() {
      assertAllowedIngestPath(pendingPath, ownerUid);
      const snap = await firestore.collection(pendingPath).get();
      return snap.docs.map((d) => ({ ...d.data(), id: d.id }));
    },
    async createPendingStatement(docId, data) {
      const target = `${pendingPath}/${docId}`;
      assertAllowedIngestPath(target, ownerUid);
      await firestore.doc(target).set(data);
    },
    async updatePendingStatement(docId, patch) {
      const target = `${pendingPath}/${docId}`;
      assertAllowedIngestPath(target, ownerUid);
      await firestore.doc(target).set(patch, { merge: true });
    },
    async getIngestMeta() {
      assertAllowedIngestPath(metaPath, ownerUid);
      const snap = await firestore.doc(metaPath).get();
      return snap.exists ? snap.data() : null;
    },
    async saveIngestMeta(data) {
      assertAllowedIngestPath(metaPath, ownerUid);
      await firestore.doc(metaPath).set(data);
    },
  };
}

/**
 * 取り込みロジック本体（重複排除・card_2 速報/確報1対1統合・読めなかったメールのハッシュ重複排除）。
 */
export async function processIngestBatch(store, payload, { mergeCardKeys = new Set(['card_2']), now = Date.now() } = {}) {
  const existing = await store.listPendingStatements();
  const seenKeys = new Set();
  for (const doc of existing) {
    if (Array.isArray(doc.sourceKeys)) {
      for (const k of doc.sourceKeys) seenKeys.add(k);
    }
  }

  let added = 0;
  let merged = 0;
  let skipped = 0;

  for (const item of payload.items) {
    const itemKey = `${item.messageIdHash}:${item.itemIndex}`;
    if (seenKeys.has(itemKey)) {
      skipped += 1;
      continue;
    }

    const canMergeStage = mergeCardKeys.has(item.cardKey) && item.type === 'use';
    let targetDoc = null;

    if (canMergeStage && item.stage === 'confirmed') {
      // 確報が届いたとき: 同一カード・利用・同額の未統合速報のうち日付が最も近い1件を選ぶ
      const candidates = existing
        .filter(
          (d) =>
            d.cardKey === item.cardKey &&
            d.type === 'use' &&
            d.stage === 'preliminary' &&
            d.amount === item.amount &&
            daysDiffAbs(d.date, item.date) <= MERGE_WINDOW_DAYS,
        )
        .sort(
          (a, b) =>
            daysDiffAbs(a.date, item.date) - daysDiffAbs(b.date, item.date) ||
            String(a.receivedDate ?? '').localeCompare(String(b.receivedDate ?? '')) ||
            (a.createdAt ?? 0) - (b.createdAt ?? 0),
        );
      if (candidates.length > 0) targetDoc = candidates[0];
    } else if (canMergeStage && item.stage === 'preliminary') {
      // 確報が先に届いていて後から速報が届いた場合も1件にまとめる（1確報につき速報は1件のみ）
      const candidates = existing
        .filter(
          (d) =>
            d.cardKey === item.cardKey &&
            d.type === 'use' &&
            d.stage === 'confirmed' &&
            d.mergedPreliminary !== true &&
            d.amount === item.amount &&
            daysDiffAbs(d.date, item.date) <= MERGE_WINDOW_DAYS,
        )
        .sort(
          (a, b) =>
            daysDiffAbs(a.date, item.date) - daysDiffAbs(b.date, item.date) ||
            String(a.receivedDate ?? '').localeCompare(String(b.receivedDate ?? '')) ||
            (a.createdAt ?? 0) - (b.createdAt ?? 0),
        );
      if (candidates.length > 0) targetDoc = candidates[0];
    }

    if (targetDoc) {
      const nextSourceKeys = [...new Set([...(targetDoc.sourceKeys ?? []), itemKey])];
      let patch;
      if (item.stage === 'confirmed') {
        patch = {
          stage: 'confirmed',
          date: item.date,
          preliminaryDate: targetDoc.preliminaryDate ?? targetDoc.date,
          mergedPreliminary: true,
          merchant: item.merchant || targetDoc.merchant || '',
          receivedDate: item.receivedDate,
          sourceKeys: nextSourceKeys,
          updatedAt: now,
        };
      } else {
        patch = {
          preliminaryDate: item.date,
          mergedPreliminary: true,
          sourceKeys: nextSourceKeys,
          updatedAt: now,
        };
      }
      await store.updatePendingStatement(targetDoc.id, patch);
      Object.assign(targetDoc, patch);
      seenKeys.add(itemKey);
      merged += 1;
      continue;
    }

    const id = crypto.randomUUID();
    const record = {
      id,
      cardKey: item.cardKey,
      date: item.date,
      receivedDate: item.receivedDate,
      amount: item.amount,
      type: item.type,
      merchant: item.merchant,
      stage: item.stage,
      status: 'pending',
      sourceKeys: [itemKey],
      mergedPreliminary: false,
      createdAt: now,
      updatedAt: now,
    };
    await store.createPendingStatement(id, record);
    existing.push(record);
    seenKeys.add(itemKey);
    added += 1;
  }

  // 読めなかったメールのハッシュ重複排除と90日保持
  const prevMeta = (await store.getIngestMeta()) ?? {};
  const prevEvents =
    prevMeta.unparsedEvents && typeof prevMeta.unparsedEvents === 'object' && !Array.isArray(prevMeta.unparsedEvents)
      ? prevMeta.unparsedEvents
      : {};
  const cutoff = now - UNPARSED_RETENTION_MS;
  const nextEvents = {};
  for (const [hash, ev] of Object.entries(prevEvents)) {
    if (ev && typeof ev.firstSeenAt === 'number' && ev.firstSeenAt >= cutoff) {
      nextEvents[hash] = ev;
    }
  }
  let newUnparsed = 0;
  for (const u of payload.unparsedItems) {
    if (!nextEvents[u.messageIdHash]) {
      nextEvents[u.messageIdHash] = {
        cardKey: u.cardKey,
        receivedDate: u.receivedDate,
        reason: u.reason,
        firstSeenAt: now,
      };
      newUnparsed += 1;
    }
  }

  await store.saveIngestMeta({
    lastReceivedAt: now,
    lastRunAt: payload.runAt,
    lastSummary: {
      receivedCount: payload.items.length,
      addedCount: added,
      mergedCount: merged,
      skippedCount: skipped,
      unparsedCount: newUnparsed,
    },
    unparsedEvents: nextEvents,
    updatedAt: now,
  });

  return { ok: true, added, merged, skipped, newUnparsed };
}

export function createIngestHandler({ getStore, env = process.env, nowFn = () => Date.now(), maxPerMinute = 10 }) {
  const hits = [];
  return async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const cfg = parseIngestConfig(env);
    if (!cfg.configured) {
      res.status(503).json({ ok: false, error: 'ingest_not_configured' });
      return;
    }

    const now = nowFn();
    while (hits.length > 0 && now - hits[0] > 60_000) hits.shift();
    if (hits.length >= maxPerMinute) {
      res.status(429).json({ ok: false, error: 'rate_limited' });
      return;
    }
    hits.push(now);

    const key = req.headers?.['x-ingest-key'];
    if (!verifyIngestKey(key, cfg.keySha256)) {
      res.status(401).json({ ok: false, error: 'unauthorized' });
      return;
    }

    const validated = validateIngestPayload(req.body);
    if (!validated.ok) {
      res.status(400).json({ ok: false, error: validated.error });
      return;
    }

    try {
      const store = getStore(cfg.ownerUid);
      const result = await processIngestBatch(store, validated.value, {
        mergeCardKeys: cfg.mergeCardKeys,
        now,
      });
      res.status(200).json(result);
    } catch (err) {
      console.error('Ingest processing failed:', err instanceof Error ? err.message : String(err));
      res.status(500).json({ ok: false, error: 'internal_error' });
    }
  };
}
