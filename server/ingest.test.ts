import { describe, expect, it } from 'vitest';
import {
  assertAllowedIngestPath,
  createIngestHandler,
  createScopedIngestStore,
  processIngestBatch,
  sha256Hex,
  validateIngestPayload,
} from './ingest.js';

function createMockFirestore() {
  const docs = new Map<string, Record<string, unknown>>();
  const accessedPaths: string[] = [];
  const writtenPaths: string[] = [];

  return {
    docs,
    accessedPaths,
    writtenPaths,
    collection(colPath: string) {
      accessedPaths.push(`collection:${colPath}`);
      return {
        async get() {
          const prefix = `${colPath}/`;
          const matched = [];
          for (const [k, v] of docs.entries()) {
            if (k.startsWith(prefix) && !k.slice(prefix.length).includes('/')) {
              const id = k.slice(prefix.length);
              matched.push({ id, data: () => ({ ...v }) });
            }
          }
          return { docs: matched };
        },
      };
    },
    doc(docPath: string) {
      accessedPaths.push(`doc:${docPath}`);
      return {
        async get() {
          const v = docs.get(docPath);
          return { exists: v !== undefined, data: () => (v ? { ...v } : undefined) };
        },
        async set(data: Record<string, unknown>, opts?: { merge?: boolean }) {
          writtenPaths.push(docPath);
          if (opts?.merge && docs.has(docPath)) {
            docs.set(docPath, { ...docs.get(docPath), ...data });
          } else {
            docs.set(docPath, { ...data });
          }
        },
      };
    },
  };
}

function mockRes() {
  return {
    statusCode: 200,
    headers: {} as Record<string, string>,
    body: undefined as unknown,
    setHeader(k: string, v: string) {
      this.headers[k] = v;
    },
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    json(payload: unknown) {
      this.body = payload;
      return this;
    },
  };
}

const HASH_A = sha256Hex('msg-a');
const HASH_B = sha256Hex('msg-b');
const HASH_C = sha256Hex('msg-c');
const HASH_D = sha256Hex('msg-d');
const HASH_UNPARSED = sha256Hex('msg-unparsed');
const OWNER_UID = 'test-owner-uid';
const TEST_KEY = 'test-ingest-secret-key-0123456789abcdef';
const TEST_KEY_HASH = sha256Hex(TEST_KEY);

describe('server/ingest security & path isolation', () => {
  it('受け取り口が pendingStatements と meta/ingest 以外のパスを拒否する', () => {
    expect(() => assertAllowedIngestPath(`users/${OWNER_UID}/pendingStatements`, OWNER_UID)).not.toThrow();
    expect(() => assertAllowedIngestPath(`users/${OWNER_UID}/pendingStatements/doc-1`, OWNER_UID)).not.toThrow();
    expect(() => assertAllowedIngestPath(`users/${OWNER_UID}/meta/ingest`, OWNER_UID)).not.toThrow();

    expect(() => assertAllowedIngestPath(`users/${OWNER_UID}/transactions`, OWNER_UID)).toThrow();
    expect(() => assertAllowedIngestPath(`users/${OWNER_UID}/transactions/tx-1`, OWNER_UID)).toThrow();
    expect(() => assertAllowedIngestPath(`users/${OWNER_UID}/accounts/acc-1`, OWNER_UID)).toThrow();
    expect(() => assertAllowedIngestPath(`users/${OWNER_UID}/meta/state`, OWNER_UID)).toThrow();
    expect(() => assertAllowedIngestPath(`users/${OWNER_UID}/meta/prefs`, OWNER_UID)).toThrow();
    expect(() => assertAllowedIngestPath('users/other-uid/pendingStatements/doc-1', OWNER_UID)).toThrow();
    expect(() => assertAllowedIngestPath(`users/${OWNER_UID}/pendingStatements/a/nested`, OWNER_UID)).toThrow();
  });

  it('鍵なし・鍵違い・設定未完・不正項目・カード番号らしき文字列を拒否する', async () => {
    const fs = createMockFirestore();
    const unconfigured = createIngestHandler({
      getStore: (uid) => createScopedIngestStore(fs, uid),
      env: {},
    });
    const res0 = mockRes();
    await unconfigured({ headers: { 'x-ingest-key': TEST_KEY }, body: { runAt: '2026-01-15T00:00:00Z', items: [] } }, res0);
    expect(res0.statusCode).toBe(503);

    const handler = createIngestHandler({
      getStore: (uid) => createScopedIngestStore(fs, uid),
      env: { INGEST_KEY_SHA256: TEST_KEY_HASH, OWNER_UID },
    });

    // 鍵なし -> 401
    const res1 = mockRes();
    await handler({ headers: {}, body: { runAt: '2026-01-15T00:00:00Z', items: [] } }, res1);
    expect(res1.statusCode).toBe(401);

    // 鍵違い -> 401
    const res2 = mockRes();
    await handler({ headers: { 'x-ingest-key': 'wrong-key' }, body: { runAt: '2026-01-15T00:00:00Z', items: [] } }, res2);
    expect(res2.statusCode).toBe(401);

    // 許可外フィールド（本文・カード番号等）-> 400
    expect(validateIngestPayload({ runAt: '2026-01-15T00:00:00Z', items: [], body: 'raw' }).ok).toBe(false);
    expect(
      validateIngestPayload({
        runAt: '2026-01-15T00:00:00Z',
        items: [
          {
            cardKey: 'card_1',
            date: '2026-01-15',
            receivedDate: '2026-01-15',
            amount: 1200,
            type: 'use',
            merchant: '4111-2222-3333-4444',
            stage: 'confirmed',
            messageIdHash: HASH_A,
            itemIndex: 0,
          },
        ],
      }).ok,
    ).toBe(false);

    // 拒否されたリクエストで Firestore に一切書き込みがないこと
    expect(fs.writtenPaths).toEqual([]);
  });

  it('全取り込み処理が pendingStatements と meta/ingest のみに書き込み、他コレクションに触れない', async () => {
    const fs = createMockFirestore();
    // 既存の収支記録（触られてはいけない）
    fs.docs.set(`users/${OWNER_UID}/transactions/tx-existing`, { id: 'tx-existing', amount: 9999 });
    const store = createScopedIngestStore(fs, OWNER_UID);

    const res = await processIngestBatch(
      store,
      {
        runAt: '2026-01-16T00:00:00Z',
        items: [
          {
            cardKey: 'card_1',
            date: '2026-01-15',
            receivedDate: '2026-01-15',
            amount: 1200,
            type: 'use',
            merchant: 'テスト商店',
            stage: 'confirmed',
            messageIdHash: HASH_A,
            itemIndex: 0,
          },
        ],
        unparsedItems: [{ cardKey: 'card_1', messageIdHash: HASH_UNPARSED, receivedDate: '2026-01-15', reason: 'parse_failed' }],
      },
      { now: 1_700_000_000_000 },
    );

    expect(res).toEqual({ ok: true, added: 1, merged: 0, skipped: 0, newUnparsed: 1 });
    for (const p of fs.writtenPaths) {
      expect(p === `users/${OWNER_UID}/meta/ingest` || p.startsWith(`users/${OWNER_UID}/pendingStatements/`)).toBe(true);
    }
    for (const p of fs.accessedPaths) {
      expect(
        p === `collection:users/${OWNER_UID}/pendingStatements` ||
          p === `doc:users/${OWNER_UID}/meta/ingest` ||
          p.startsWith(`doc:users/${OWNER_UID}/pendingStatements/`),
      ).toBe(true);
    }
    expect(fs.docs.get(`users/${OWNER_UID}/transactions/tx-existing`)).toEqual({ id: 'tx-existing', amount: 9999 });
  });
});

describe('server/ingest deduplication & stage merge rules', () => {
  it('1通に複数件ある場合に itemIndex ごとに保存し、確定・無視済みでも翌日の再送で復活しない', async () => {
    const fs = createMockFirestore();
    const store = createScopedIngestStore(fs, OWNER_UID);

    const payload = {
      runAt: '2026-01-16T00:00:00Z',
      items: [
        { cardKey: 'card_1', date: '2026-01-01', receivedDate: '2026-01-15', amount: 500, type: 'use', merchant: 'テストサービス1', stage: 'confirmed', messageIdHash: HASH_A, itemIndex: 0 },
        { cardKey: 'card_1', date: '2026-01-02', receivedDate: '2026-01-15', amount: 500, type: 'refund', merchant: 'テストサービス2', stage: 'confirmed', messageIdHash: HASH_A, itemIndex: 1 },
      ],
      unparsedItems: [],
    };
    const r1 = await processIngestBatch(store, payload, { now: 1000 });
    expect(r1).toMatchObject({ added: 2, merged: 0, skipped: 0 });

    // ユーザーが確定・無視した状態を模擬（削除せず status のみ変更）
    const docs = await store.listPendingStatements();
    await store.updatePendingStatement(docs[0].id, { status: 'confirmed' });
    await store.updatePendingStatement(docs[1].id, { status: 'ignored' });

    // 翌日同じメールが再送されても重複スキップされ復活しない
    const r2 = await processIngestBatch(store, payload, { now: 2000 });
    expect(r2).toMatchObject({ added: 0, merged: 0, skipped: 2 });
    const after = await store.listPendingStatements();
    expect(after).toHaveLength(2);
    expect(after.map((d) => d.status).sort()).toEqual(['confirmed', 'ignored']);
  });

  it('card_1 は同額・同日でも統合せず、返金も利用と統合しない', async () => {
    const fs = createMockFirestore();
    const store = createScopedIngestStore(fs, OWNER_UID);

    await processIngestBatch(
      store,
      {
        runAt: '2026-01-15T00:00:00Z',
        items: [
          { cardKey: 'card_1', date: '2026-01-15', receivedDate: '2026-01-15', amount: 500, type: 'use', merchant: 'テスト店A', stage: 'confirmed', messageIdHash: HASH_A, itemIndex: 0 },
        ],
        unparsedItems: [],
      },
      { now: 1000 },
    );
    const r2 = await processIngestBatch(
      store,
      {
        runAt: '2026-01-16T00:00:00Z',
        items: [
          { cardKey: 'card_1', date: '2026-01-15', receivedDate: '2026-01-16', amount: 500, type: 'use', merchant: 'テスト店B', stage: 'confirmed', messageIdHash: HASH_B, itemIndex: 0 },
          { cardKey: 'card_2', date: '2026-01-05', receivedDate: '2026-01-05', amount: 1200, type: 'use', merchant: '', stage: 'preliminary', messageIdHash: HASH_C, itemIndex: 0 },
          { cardKey: 'card_2', date: '2026-01-06', receivedDate: '2026-01-08', amount: 1200, type: 'refund', merchant: 'テスト商店', stage: 'confirmed', messageIdHash: HASH_D, itemIndex: 0 },
        ],
        unparsedItems: [],
      },
      { now: 2000 },
    );
    expect(r2).toMatchObject({ added: 3, merged: 0, skipped: 0 });
    expect(await store.listPendingStatements()).toHaveLength(4);
  });

  it('card_2 の速報→確報は最も日付が近い1件だけ統合し、確報→速報の逆順も1件にまとめる。金額違いは統合しない', async () => {
    const fs = createMockFirestore();
    const store = createScopedIngestStore(fs, OWNER_UID);

    // 速報2件（1/01 と 1/05、同額 1200円）
    await processIngestBatch(
      store,
      {
        runAt: '2026-01-05T10:00:00Z',
        items: [
          { cardKey: 'card_2', date: '2026-01-01', receivedDate: '2026-01-01', amount: 1200, type: 'use', merchant: '', stage: 'preliminary', messageIdHash: HASH_A, itemIndex: 0 },
          { cardKey: 'card_2', date: '2026-01-05', receivedDate: '2026-01-05', amount: 1200, type: 'use', merchant: '', stage: 'preliminary', messageIdHash: HASH_B, itemIndex: 0 },
        ],
        unparsedItems: [],
      },
      { now: 1000 },
    );

    // 確報（1/06、1200円）-> 日付が最も近い 1/05 の速報だけに統合される
    // 別金額の確報（1/05、1300円）-> 金額が違うので統合されず新規追加される
    const r2 = await processIngestBatch(
      store,
      {
        runAt: '2026-01-08T00:00:00Z',
        items: [
          { cardKey: 'card_2', date: '2026-01-06', receivedDate: '2026-01-08', amount: 1200, type: 'use', merchant: 'テスト商店', stage: 'confirmed', messageIdHash: HASH_C, itemIndex: 0 },
          { cardKey: 'card_2', date: '2026-01-05', receivedDate: '2026-01-08', amount: 1300, type: 'use', merchant: 'テスト別額店', stage: 'confirmed', messageIdHash: HASH_D, itemIndex: 0 },
        ],
        unparsedItems: [],
      },
      { now: 2000 },
    );
    expect(r2).toMatchObject({ added: 1, merged: 1, skipped: 0 });
    const list1 = await store.listPendingStatements();
    expect(list1).toHaveLength(3);
    const stillPrelim = list1.find((d) => d.stage === 'preliminary');
    expect(stillPrelim?.date).toBe('2026-01-01');
    const mergedDoc = list1.find((d) => d.merchant === 'テスト商店');
    expect(mergedDoc?.stage).toBe('confirmed');
    expect(mergedDoc?.date).toBe('2026-01-06');
    expect(mergedDoc?.preliminaryDate).toBe('2026-01-05');

    // 確報が先に来て、後から速報が来たケース（1/05 の 1300円確報に 1/04 の 1300円速報が到着）
    const hashLatePrelim = sha256Hex('msg-late-prelim');
    const r3 = await processIngestBatch(
      store,
      {
        runAt: '2026-01-09T00:00:00Z',
        items: [
          { cardKey: 'card_2', date: '2026-01-04', receivedDate: '2026-01-04', amount: 1300, type: 'use', merchant: '', stage: 'preliminary', messageIdHash: hashLatePrelim, itemIndex: 0 },
        ],
        unparsedItems: [],
      },
      { now: 3000 },
    );
    expect(r3).toMatchObject({ added: 0, merged: 1, skipped: 0 });
    expect(await store.listPendingStatements()).toHaveLength(3);
  });

  it('読めなかったメールの同じハッシュを毎日数え直さない', async () => {
    const fs = createMockFirestore();
    const store = createScopedIngestStore(fs, OWNER_UID);

    const r1 = await processIngestBatch(
      store,
      {
        runAt: '2026-01-15T00:00:00Z',
        items: [],
        unparsedItems: [{ cardKey: 'card_1', messageIdHash: HASH_UNPARSED, receivedDate: '2026-01-15', reason: 'parse_failed' }],
      },
      { now: 1000 },
    );
    expect(r1.newUnparsed).toBe(1);

    const r2 = await processIngestBatch(
      store,
      {
        runAt: '2026-01-16T00:00:00Z',
        items: [],
        unparsedItems: [{ cardKey: 'card_1', messageIdHash: HASH_UNPARSED, receivedDate: '2026-01-15', reason: 'parse_failed' }],
      },
      { now: 2000 },
    );
    expect(r2.newUnparsed).toBe(0);
    const meta = await store.getIngestMeta();
    expect(Object.keys(meta?.unparsedEvents ?? {})).toEqual([HASH_UNPARSED]);
  });
});
