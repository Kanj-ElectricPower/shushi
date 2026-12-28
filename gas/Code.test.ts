import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { createScopedIngestStore, processIngestBatch, validateIngestPayload } from '../server/ingest.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const GAS_CODE = fs.readFileSync(path.join(__dirname, 'Code.gs'), 'utf8');
const APPS_SCRIPT_MANIFEST = JSON.parse(fs.readFileSync(path.join(__dirname, 'appsscript.json'), 'utf8')) as {
  dependencies?: { enabledAdvancedServices?: { userSymbol: string; version: string; serviceId: string }[] };
  oauthScopes?: string[];
};

interface MockMessage {
  id: string;
  from: string;
  subject: string;
  date: Date;
  body: string;
  multipart?: boolean;
  bodyEncoding?: 'bytes' | 'base64url';
}

interface FetchOptions {
  method: string;
  contentType?: string;
  headers: Record<string, string>;
  payload: string;
  followRedirects?: boolean;
  muteHttpExceptions?: boolean;
}

function encodeBase64Url(text: string): string {
  return Buffer.from(text, 'utf8')
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');
}

function encodeSignedBytes(text: string): number[] {
  const buf = Buffer.from(text, 'utf8');
  return Array.from(buf, (b) => (b > 127 ? b - 256 : b));
}

function encodePartData(text: string, mode: 'bytes' | 'base64url' = 'bytes'): number[] | string {
  return mode === 'base64url' ? encodeBase64Url(text) : encodeSignedBytes(text);
}

function toGmailApiMessage(m: MockMessage) {
  const headers = [
    { name: 'From', value: m.from },
    { name: 'Subject', value: m.subject },
    { name: 'Date', value: m.date.toUTCString() },
  ];
  const mode = m.bodyEncoding ?? 'bytes';
  const encodedBody = encodePartData(m.body, mode);
  const payload = m.multipart
    ? {
        mimeType: 'multipart/alternative',
        headers,
        parts: [
          { mimeType: 'text/plain', body: { data: encodedBody } },
          { mimeType: 'text/html', body: { data: encodePartData(`<p>${m.body}</p>`, mode) } },
        ],
      }
    : {
        mimeType: 'text/plain',
        headers,
        body: { data: encodedBody },
      };

  return {
    id: m.id,
    internalDate: String(m.date.getTime()),
    payload,
  };
}

function createGasRuntime({
  props = {},
  messages = [],
  pageSize = 100,
  fetchImpl,
}: {
  props?: Record<string, string>;
  messages?: MockMessage[];
  pageSize?: number;
  fetchImpl?: (url: string, opts: FetchOptions) => { status: number; body: string };
}) {
  const store = { ...props };
  const logs: string[] = [];
  const triggers: string[] = [];
  const fetchCalls: { url: string; opts: FetchOptions }[] = [];
  const msgMap = new Map(messages.map((m) => [m.id, toGmailApiMessage(m)]));

  // 注意: GmailApp はあえて定義せず、Gmail 拡張サービス（Gmail API v1）のみで動作することを強制検証する
  const sandbox: Record<string, unknown> = {
    Logger: {
      log(msg: unknown) {
        logs.push(String(msg));
      },
    },
    PropertiesService: {
      getScriptProperties() {
        return {
          getProperty(k: string) {
            return Object.prototype.hasOwnProperty.call(store, k) ? store[k] : null;
          },
          setProperty(k: string, v: string) {
            store[k] = String(v);
          },
        };
      },
    },
    Utilities: {
      DigestAlgorithm: { SHA_256: 'SHA_256' },
      Charset: { UTF_8: 'UTF_8' },
      computeDigest(_alg: string, input: string) {
        const buf = crypto.createHash('sha256').update(input, 'utf8').digest();
        return Array.from(buf, (b) => (b > 127 ? b - 256 : b));
      },
      base64DecodeWebSafe(input: string) {
        if (typeof input !== 'string' || !/^[A-Za-z0-9\-_=]+$/.test(input)) {
          throw new Error('文字列をデコードできませんでした。');
        }
        const b64 = input.replace(/-/g, '+').replace(/_/g, '/');
        const pad = b64.length % 4 === 0 ? '' : '='.repeat(4 - (b64.length % 4));
        const buf = Buffer.from(b64 + pad, 'base64');
        return Array.from(buf, (b) => (b > 127 ? b - 256 : b));
      },
      newBlob(bytes: number[]) {
        const buf = Buffer.from(bytes.map((b) => (b < 0 ? b + 256 : b)));
        return {
          getDataAsString(charset = 'UTF-8') {
            return buf.toString(charset.toLowerCase() === 'utf-8' ? 'utf8' : 'utf8');
          },
        };
      },
    },
    Gmail: {
      Users: {
        Messages: {
          list(userId: string, opts?: { q?: string; maxResults?: number; pageToken?: string }) {
            if (userId !== 'me') throw new Error('Expected userId to be "me"');
            const offset = opts?.pageToken ? Number(opts.pageToken) : 0;
            const limit = Math.min(opts?.maxResults ?? pageSize, pageSize);
            const slice = messages.slice(offset, offset + limit).map((m) => ({ id: m.id }));
            const nextOffset = offset + slice.length;
            return {
              messages: slice,
              ...(nextOffset < messages.length ? { nextPageToken: String(nextOffset) } : {}),
            };
          },
          get(userId: string, id: string, opts?: { format?: string }) {
            if (userId !== 'me') throw new Error('Expected userId to be "me"');
            if (opts?.format !== 'full') throw new Error('Expected format "full"');
            const found = msgMap.get(id);
            if (!found) throw new Error(`Unknown message id: ${id}`);
            return found;
          },
        },
      },
    },
    UrlFetchApp: {
      fetch(url: string, opts: FetchOptions) {
        fetchCalls.push({ url, opts });
        if (!fetchImpl) throw new Error('Unexpected UrlFetchApp.fetch call');
        const res = fetchImpl(url, opts);
        return {
          getResponseCode: () => res.status,
          getContentText: () => res.body,
        };
      },
    },
    ScriptApp: {
      getProjectTriggers() {
        return triggers.map((fn, idx) => ({ getHandlerFunction: () => fn, idx }));
      },
      deleteTrigger(t: { idx: number }) {
        triggers.splice(t.idx, 1);
      },
      newTrigger(fn: string) {
        return {
          timeBased() {
            return {
              everyDays() {
                return {
                  atHour() {
                    return {
                      inTimezone() {
                        return {
                          create() {
                            triggers.push(fn);
                          },
                        };
                      },
                    };
                  },
                };
              },
            };
          },
        };
      },
    },
  };

  vm.createContext(sandbox);
  vm.runInContext(GAS_CODE, sandbox);
  return { sandbox: sandbox as Record<string, (...args: unknown[]) => unknown>, store, logs, fetchCalls, triggers };
}

const FICTIONAL_PROPS = {
  INGEST_URL: 'https://example.test/api/ingest/card-notifications',
  INGEST_API_KEY: 'dummy-test-key-secret-value-never-log',
  CARD1_KEY: 'card_1',
  CARD1_FROM: 'card1@example.test',
  CARD1_SUBJECT_REGULAR: '架空カードA／ショッピングご利用のお知らせ',
  CARD1_SUBJECT_ARRIVAL: '（売上到着分）架空カードA/ショッピングご利用のお知らせ',
  CARD1_EXCLUDE_SUBJECTS: 'ご利用不可のお知らせ,お振替内容確定のご案内',
  CARD2_KEY: 'card_2',
  CARD2_FROM: 'card2@example.test',
  CARD2_SUBJECT_PRELIM: '◆速報版◆架空カードBご利用情報のお知らせ（本人会員利用）',
  CARD2_SUBJECT_CONFIRMED: '－確報版－ 架空カードBご利用情報のお知らせ（本人会員利用）',
  CARD2_SUBJECT_REFUND: '－確報版－ 架空カードB払い戻し情報のお知らせ（本人会員利用）',
  CARD2_EXCLUDE_SUBJECTS: '明細更新,引落日',
  SUSPECT_SUBJECT_KEYWORDS: 'ご利用,利用,払い戻し,払戻,返金',
};

describe('gas/appsscript.json manifest scopes & Gmail API Advanced Service', () => {
  it('gmail.readonly のみに絞り、mail.google.com へ広げずに Gmail API v1 拡張サービスを有効化している', () => {
    const scopes = APPS_SCRIPT_MANIFEST.oauthScopes ?? [];
    expect(scopes).toContain('https://www.googleapis.com/auth/gmail.readonly');
    expect(scopes).toContain('https://www.googleapis.com/auth/script.external_request');
    expect(scopes).toContain('https://www.googleapis.com/auth/script.scriptapp');
    expect(scopes).not.toContain('https://mail.google.com/');
    expect(scopes).toHaveLength(3);

    const services = APPS_SCRIPT_MANIFEST.dependencies?.enabledAdvancedServices ?? [];
    expect(services).toContainEqual({ userSymbol: 'Gmail', version: 'v1', serviceId: 'gmail' });
    // コード内で GmailApp を使用しないこと
    expect(GAS_CODE).not.toMatch(/\bGmailApp\b/);
  });
});

describe('gas/Code.gs required Script Properties, HTTPS enforcement, and redirect safety', () => {
  const REQUIRED_ALL = [
    'INGEST_URL',
    'INGEST_API_KEY',
    'CARD1_FROM',
    'CARD1_SUBJECT_REGULAR',
    'CARD1_SUBJECT_ARRIVAL',
    'CARD2_FROM',
    'CARD2_SUBJECT_PRELIM',
    'CARD2_SUBJECT_CONFIRMED',
    'CARD2_SUBJECT_REFUND',
  ] as const;

  it('必須9項目のうち1つでも空なら送信せず設定名だけのエラーで止まる', () => {
    for (const missingKey of REQUIRED_ALL) {
      const props = { ...FICTIONAL_PROPS, [missingKey]: '   ' };
      const rt = createGasRuntime({
        props,
        fetchImpl: () => ({ status: 200, body: '{}' }),
      });
      let caught: { name?: string; message?: string } | undefined;
      try {
        rt.sandbox.runDailyIngest();
      } catch (e) {
        caught = e as { name?: string; message?: string };
      }
      expect(caught?.name).toBe('Error');
      expect(caught?.message).toContain(missingKey);
      // 他のプロパティの値や秘密鍵がエラーに含まれないこと
      expect(caught?.message).not.toContain(FICTIONAL_PROPS.INGEST_API_KEY);
      expect(caught?.message).not.toContain(FICTIONAL_PROPS.INGEST_URL);
      expect(caught?.message).not.toContain(FICTIONAL_PROPS.CARD1_FROM);
      expect(rt.fetchCalls).toHaveLength(0);
    }
  });

  it('testDryRun は INGEST_URL と INGEST_API_KEY が空でも動作し、カード必須項目が欠ければ設定名で止まる', () => {
    const recentDate = new Date(Date.now() - 2 * 86400000);
    const dryProps = { ...FICTIONAL_PROPS, INGEST_URL: '', INGEST_API_KEY: '' };
    const rtOk = createGasRuntime({
      props: dryProps,
      messages: [
        {
          id: 'dry-empty-send',
          from: 'card1@example.test',
          subject: FICTIONAL_PROPS.CARD1_SUBJECT_REGULAR,
          date: recentDate,
          body: '【ご利用日時(日本時間)】　2026/12/26 12:34\n【ご利用金額】　1,000円\n【ご利用先】　テスト店',
        },
      ],
    });
    expect(() => rtOk.sandbox.testDryRun()).not.toThrow();
    expect(rtOk.fetchCalls).toHaveLength(0);
    expect(rtOk.logs[0]).toContain('"extractedItems":1');

    const rtMissingCard = createGasRuntime({
      props: { ...dryProps, CARD2_SUBJECT_REFUND: '' },
    });
    expect(() => rtMissingCard.sandbox.testDryRun()).toThrow(/CARD2_SUBJECT_REFUND/);
  });

  it('INGEST_URL が https:// で始まらない場合は送信せずエラーで止まる', () => {
    for (const badUrl of ['http://example.test/api/ingest/card-notifications', 'ftp://example.test/ingest', 'example.test/ingest']) {
      const rt = createGasRuntime({
        props: { ...FICTIONAL_PROPS, INGEST_URL: badUrl },
        fetchImpl: () => ({ status: 200, body: '{}' }),
      });
      let caught: { name?: string; message?: string } | undefined;
      try {
        rt.sandbox.runDailyIngest();
      } catch (e) {
        caught = e as { name?: string; message?: string };
      }
      expect(caught?.name).toBe('Error');
      expect(caught?.message).toContain('INGEST_URL');
      expect(caught?.message).not.toContain(badUrl);
      expect(caught?.message).not.toContain(FICTIONAL_PROPS.INGEST_API_KEY);
      expect(rt.fetchCalls).toHaveLength(0);
    }
  });

  it('UrlFetchApp.fetch は followRedirects: false を指定し、転送応答（302）はエラー扱いになる', () => {
    const rt = createGasRuntime({
      props: FICTIONAL_PROPS,
      fetchImpl: () => ({ status: 302, body: '' }),
    });
    expect(() => rt.sandbox.runDailyIngest()).toThrow(/HTTP 302/);
    expect(rt.fetchCalls).toHaveLength(1);
    expect(rt.fetchCalls[0].opts.followRedirects).toBe(false);
    expect(rt.store.INITIAL_BACKFILL_DONE).toBeUndefined();
  });
});

describe('gas/Code.gs parsers, unknown_subject detection, dry-run logging, and retry on send failure', () => {
  it('card_1 の通常・売上到着分（複数・返金含む）・除外・読めないメールをページング含め正確に分類する', () => {
    const now = new Date('2026-01-20T00:00:00Z');
    const messages: MockMessage[] = [
      // 通常利用（1通1件・multipart MIME 形式）
      {
        id: 'm1',
        from: 'Card One <card1@example.test>',
        subject: FICTIONAL_PROPS.CARD1_SUBJECT_REGULAR,
        date: new Date('2026-01-15T04:00:00Z'), // JST 2026-01-15
        body: '【ご利用日時(日本時間)】　2026/01/15 12:34\n【ご利用金額】　1,200円\n【ご利用先】　テストシヨウテン　エキマエテン',
        multipart: true,
      },
      // 売上到着分（1通2件：通常 + 返金「- 500円」）
      {
        id: 'm2',
        from: 'card1@example.test',
        subject: FICTIONAL_PROPS.CARD1_SUBJECT_ARRIVAL,
        date: new Date('2026-01-16T15:30:00Z'), // JST 2026-01-17
        body: [
          '　◆ご利用１',
          '　　【ご利用日】　2026/01/01',
          '　　【ご利用金額】　500円',
          '　　【ご利用先】　テストサ－ビス利用料',
          '　◆ご利用２',
          '　　【ご利用日】　2026/01/02',
          '　　【ご利用金額】　- 500円',
          '　　【ご利用先】　テスト返金先',
        ].join('\n'),
      },
      // 除外件名（ご利用不可のお知らせ：「ご利用」を含むが除外語優先で ignored になること）
      {
        id: 'm3',
        from: 'card1@example.test',
        subject: '架空カードA／ショッピングご利用不可のお知らせ',
        date: new Date('2026-01-17T00:00:00Z'),
        body: '【ご利用日時(日本時間)】　2026/01/17 10:00\n【ご利用金額】　9,999円\n【ご利用先】　決済失敗店',
      },
      // 読めない形式の売上到着分 -> 推測せず unparsed
      {
        id: 'm4',
        from: 'card1@example.test',
        subject: FICTIONAL_PROPS.CARD1_SUBJECT_ARRIVAL,
        date: new Date('2026-01-18T00:00:00Z'),
        body: '想定外の書式です。金額 300円',
      },
    ];

    // pageSize: 2 にして nextPageToken のページネーションもテスト
    const rt = createGasRuntime({ props: FICTIONAL_PROPS, messages, pageSize: 2 });
    const loaded = (rt.sandbox as unknown as { loadConfig_: (p: unknown) => unknown }).loadConfig_({
      getProperty: (k: string) => FICTIONAL_PROPS[k as keyof typeof FICTIONAL_PROPS] ?? null,
    });
    const collected = (
      rt.sandbox as unknown as {
        collectNotifications_: (
          c: unknown,
          d: number,
          n: Date,
        ) => { items: Record<string, unknown>[]; unparsedItems: Record<string, unknown>[]; stats: Record<string, unknown> };
      }
    ).collectNotifications_(loaded, 14, now);

    expect(collected.items).toHaveLength(3);
    expect(collected.items[0]).toMatchObject({
      cardKey: 'card_1',
      date: '2026-01-15',
      receivedDate: '2026-01-15',
      amount: 1200,
      type: 'use',
      merchant: 'テストシヨウテン エキマエテン',
      stage: 'confirmed',
      itemIndex: 0,
    });
    expect(collected.items[1]).toMatchObject({
      cardKey: 'card_1',
      date: '2026-01-01',
      receivedDate: '2026-01-17',
      amount: 500,
      type: 'use',
      merchant: 'テストサ－ビス利用料',
      itemIndex: 0,
    });
    expect(collected.items[2]).toMatchObject({
      cardKey: 'card_1',
      date: '2026-01-02',
      receivedDate: '2026-01-17',
      amount: 500,
      type: 'refund',
      merchant: 'テスト返金先',
      itemIndex: 1,
    });
    expect(collected.unparsedItems).toHaveLength(1);
    expect(collected.unparsedItems[0]).toMatchObject({ cardKey: 'card_1', receivedDate: '2026-01-18' });
    expect(collected.stats.ignoredMessages).toBe(1);

    // サーバーの入力検証もすべて通ること
    expect(validateIngestPayload({ runAt: now.toISOString(), items: collected.items, unparsedItems: collected.unparsedItems }).ok).toBe(true);
  });

  it('登録差出人で件名不一致・除外外・利用通知らしい語を含むメールを unknown_subject として unparsed にする', () => {
    const now = new Date('2026-01-20T00:00:00Z');
    const messages: MockMessage[] = [
      // card_1 で件名が変更されたケース（「ご利用」を含む）-> unknown_subject
      {
        id: 'u1',
        from: 'card1@example.test',
        subject: '【新書式】架空カードA ご利用速報メール',
        date: new Date('2026-01-18T01:00:00Z'),
        body: '本文',
      },
      // card_2 で返金件名が変更されたケース（「払い戻し」を含む）-> unknown_subject
      {
        id: 'u2',
        from: 'card2@example.test',
        subject: '架空カードB 払い戻し完了のご案内（改訂）',
        date: new Date('2026-01-18T02:00:00Z'),
        body: '本文',
      },
      // 除外語に当たるメール（card_2: 明細更新）-> ignored
      {
        id: 'u3',
        from: 'card2@example.test',
        subject: 'ご利用明細更新のお知らせ',
        date: new Date('2026-01-18T03:00:00Z'),
        body: '本文',
      },
      // 利用通知らしい語を含まない一般案内 -> ignored
      {
        id: 'u4',
        from: 'card1@example.test',
        subject: 'キャンペーンのご案内',
        date: new Date('2026-01-18T04:00:00Z'),
        body: '本文',
      },
      // 未登録の差出人 -> 利用通知らしい語を含んでいても ignored
      {
        id: 'u5',
        from: 'other@example.test',
        subject: 'ご利用のお知らせ',
        date: new Date('2026-01-18T05:00:00Z'),
        body: '本文',
      },
    ];

    const rt = createGasRuntime({ props: FICTIONAL_PROPS, messages });
    const loaded = (rt.sandbox as unknown as { loadConfig_: (p: unknown) => unknown }).loadConfig_({
      getProperty: (k: string) => FICTIONAL_PROPS[k as keyof typeof FICTIONAL_PROPS] ?? null,
    });
    const collected = (
      rt.sandbox as unknown as {
        collectNotifications_: (
          c: unknown,
          d: number,
          n: Date,
        ) => { items: Record<string, unknown>[]; unparsedItems: Record<string, unknown>[]; stats: Record<string, unknown> };
      }
    ).collectNotifications_(loaded, 14, now);

    expect(collected.items).toHaveLength(0);
    expect(collected.unparsedItems).toHaveLength(2);
    expect(collected.unparsedItems[0]).toMatchObject({ cardKey: 'card_1', reason: 'unknown_subject', receivedDate: '2026-01-18' });
    expect(collected.unparsedItems[1]).toMatchObject({ cardKey: 'card_2', reason: 'unknown_subject', receivedDate: '2026-01-18' });
    expect(collected.stats.ignoredMessages).toBe(3);

    expect(validateIngestPayload({ runAt: now.toISOString(), items: collected.items, unparsedItems: collected.unparsedItems }).ok).toBe(true);
  });

  it('card_2 の速報（1桁月日時・汎用加盟店除外）・確報・返金・除外件名を正確に読み取る', () => {
    const now = new Date('2026-01-15T00:00:00Z');
    const messages: MockMessage[] = [
      {
        id: 'v1',
        from: 'card2@example.test',
        subject: FICTIONAL_PROPS.CARD2_SUBJECT_PRELIM,
        date: new Date('2026-01-05T01:00:00Z'),
        body: '・ 利用日時 　：2026/1/5 9:05:10\n・ 利用種別 　：オンライン\n・ 利用金額 　：1,200円\n・ 利用加盟店 ：国内加盟店',
      },
      {
        id: 'v2',
        from: 'card2@example.test',
        subject: FICTIONAL_PROPS.CARD2_SUBJECT_CONFIRMED,
        date: new Date('2026-01-08T01:00:00Z'),
        body: '・ 利用日　 　：2026/01/06\n・ 利用金額 　：1,200円\n・ 利用加盟店 ：テスト商店（ツウハン）',
      },
      {
        id: 'v3',
        from: 'card2@example.test',
        subject: FICTIONAL_PROPS.CARD2_SUBJECT_REFUND,
        date: new Date('2026-01-09T01:00:00Z'),
        body: '・ 利用日　 　：2026/01/06\n・ 利用金額 　：-1,200円\n・ 利用加盟店 ：テスト商店（ツウハン）',
      },
      {
        id: 'v4',
        from: 'card2@example.test',
        subject: '重要なお知らせ：明細更新のご案内',
        date: new Date('2026-01-10T01:00:00Z'),
        body: 'お知らせ本文',
      },
    ];

    const rt = createGasRuntime({ props: FICTIONAL_PROPS, messages });
    const loaded = (rt.sandbox as unknown as { loadConfig_: (p: unknown) => unknown }).loadConfig_({
      getProperty: (k: string) => FICTIONAL_PROPS[k as keyof typeof FICTIONAL_PROPS] ?? null,
    });
    const collected = (
      rt.sandbox as unknown as {
        collectNotifications_: (
          c: unknown,
          d: number,
          n: Date,
        ) => { items: Record<string, unknown>[]; unparsedItems: Record<string, unknown>[]; stats: Record<string, unknown> };
      }
    ).collectNotifications_(loaded, 14, now);

    expect(collected.items).toHaveLength(3);
    expect(collected.items[0]).toMatchObject({ cardKey: 'card_2', date: '2026-01-05', amount: 1200, type: 'use', merchant: '', stage: 'preliminary' });
    expect(collected.items[1]).toMatchObject({ cardKey: 'card_2', date: '2026-01-06', amount: 1200, type: 'use', merchant: 'テスト商店（ツウハン）', stage: 'confirmed' });
    expect(collected.items[2]).toMatchObject({ cardKey: 'card_2', date: '2026-01-06', amount: 1200, type: 'refund', merchant: 'テスト商店（ツウハン）', stage: 'confirmed' });
    expect(collected.unparsedItems).toHaveLength(0);
    expect(collected.stats.ignoredMessages).toBe(1);
  });

  it('testDryRun は送信せず件数だけをログに出し、本文・店名・金額・鍵を一切出力しない', () => {
    const recentDate = new Date(Date.now() - 2 * 86400000);
    const messages: MockMessage[] = [
      {
        id: 'dry-1',
        from: 'card1@example.test',
        subject: FICTIONAL_PROPS.CARD1_SUBJECT_REGULAR,
        date: recentDate,
        body: '秘密の本文テキスト\n【ご利用日時(日本時間)】　2026/12/26 12:34\n【ご利用金額】　77,777円\n【ご利用先】　ヒミツショウテン',
      },
    ];
    const rt = createGasRuntime({ props: FICTIONAL_PROPS, messages });
    rt.sandbox.testDryRun();

    expect(rt.fetchCalls).toHaveLength(0);
    expect(rt.logs).toHaveLength(1);
    const logText = rt.logs[0];
    expect(logText).toContain('"mode":"testDryRun"');
    expect(logText).toContain('"extractedItems":1');
    expect(logText).not.toContain('秘密の本文');
    expect(logText).not.toContain('ヒミツショウテン');
    expect(logText).not.toContain('77,777');
    expect(logText).not.toContain('77777');
    expect(logText).not.toContain(FICTIONAL_PROPS.INGEST_API_KEY);
    expect(logText).not.toContain('card1@example.test');
  });

  it('送信に失敗したときは初回完了フラグを立てず、次回実行で再送されて取り込まれる', async () => {
    const recentDate = new Date(Date.now() - 2 * 86400000);
    const messages: MockMessage[] = [
      {
        id: 'retry-1',
        from: 'card1@example.test',
        subject: FICTIONAL_PROPS.CARD1_SUBJECT_REGULAR,
        date: recentDate,
        body: '【ご利用日時(日本時間)】　2026/12/26 12:34\n【ご利用金額】　1,500円\n【ご利用先】　リトライ商店',
      },
    ];

    // 簡易インメモリ受け取り先ストア
    const docs = new Map<string, Record<string, unknown>>();
    const mockFs = {
      collection: (colPath: string) => ({
        get: async () => ({
          docs: [...docs.entries()]
            .filter(([k]) => k.startsWith(`${colPath}/`))
            .map(([k, v]) => ({ id: k.slice(colPath.length + 1), data: () => ({ ...v }) })),
        }),
      }),
      doc: (docPath: string) => ({
        get: async () => ({ exists: docs.has(docPath), data: () => (docs.has(docPath) ? { ...docs.get(docPath) } : undefined) }),
        set: async (data: Record<string, unknown>, opts?: { merge?: boolean }) => {
          docs.set(docPath, opts?.merge && docs.has(docPath) ? { ...docs.get(docPath), ...data } : { ...data });
        },
      }),
    };
    const scopedStore = createScopedIngestStore(mockFs, 'uid-test');

    let attempt = 0;
    const pendingPromises: Promise<unknown>[] = [];
    const rt = createGasRuntime({
      props: FICTIONAL_PROPS,
      messages,
      fetchImpl: (_url, opts) => {
        expect(opts.followRedirects).toBe(false);
        attempt += 1;
        if (attempt === 1) {
          return { status: 503, body: '{"ok":false}' };
        }
        const parsed = validateIngestPayload(JSON.parse(opts.payload));
        if (!parsed.ok) return { status: 400, body: '{}' };
        pendingPromises.push(processIngestBatch(scopedStore, parsed.value, { now: Date.now() }));
        return { status: 200, body: JSON.stringify({ ok: true, added: 1, merged: 0, skipped: 0, newUnparsed: 0 }) };
      },
    });

    // 1回目: 送信失敗 -> 例外になり INITIAL_BACKFILL_DONE は立たない
    expect(() => rt.sandbox.runDailyIngest()).toThrow(/HTTP 503/);
    expect(rt.store.INITIAL_BACKFILL_DONE).toBeUndefined();

    // 2回目: 再度35日分で再送されて成功 -> INITIAL_BACKFILL_DONE = 'true'
    rt.sandbox.runDailyIngest();
    await Promise.all(pendingPromises);
    expect(rt.store.INITIAL_BACKFILL_DONE).toBe('true');
    expect(rt.fetchCalls).toHaveLength(2);
    expect(await scopedStore.listPendingStatements()).toHaveLength(1);
  });

  it('Gmail APIのpart.body.dataがバイト配列でもBase64url文字列でも正しくデコードして抽出する', () => {
    const recentDate = new Date(Date.now() - 1 * 86400000);
    const messages: MockMessage[] = [
      {
        id: 'enc-bytes',
        from: 'card1@example.test',
        subject: FICTIONAL_PROPS.CARD1_SUBJECT_REGULAR,
        date: recentDate,
        body: '【ご利用日時(日本時間)】　2026/12/27 10:00\n【ご利用金額】　1,100円\n【ご利用先】　バイト配列商店',
        multipart: true,
        bodyEncoding: 'bytes',
      },
      {
        id: 'enc-b64url',
        from: 'card1@example.test',
        subject: FICTIONAL_PROPS.CARD1_SUBJECT_REGULAR,
        date: recentDate,
        body: '【ご利用日時(日本時間)】　2026/12/27 11:00\n【ご利用金額】　2,200円\n【ご利用先】　ベース64商店',
        multipart: true,
        bodyEncoding: 'base64url',
      },
    ];
    const rt = createGasRuntime({ props: FICTIONAL_PROPS, messages });
    const stats = rt.sandbox.testDryRun() as { parsedMessages: number; unparsedMessages: number };
    expect(stats.parsedMessages).toBe(2);
    expect(stats.unparsedMessages).toBe(0);
  });
});
