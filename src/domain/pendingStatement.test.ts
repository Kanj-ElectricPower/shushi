import { describe, expect, it } from 'vitest';
import {
  AUTO_INGEST_LINE_BASE,
  AUTO_INGEST_SOURCE,
  INGEST_STALE_MS,
  activeUnparsedEvents,
  isIngestStale,
  isStalePreliminary,
  matchesTransferKeyword,
  pendingStatementsToRows,
  type IngestMeta,
  type PendingStatement,
} from './pendingStatement';

function makeItem(overrides: Partial<PendingStatement> = {}): PendingStatement {
  return {
    id: 'ps-1',
    cardKey: 'card_2',
    date: '2026-01-05',
    receivedDate: '2026-01-05',
    amount: 1200,
    type: 'use',
    merchant: 'テスト商店',
    stage: 'confirmed',
    status: 'pending',
    sourceKeys: ['hash:0'],
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    ...overrides,
  };
}

describe('isIngestStale (54時間警告)', () => {
  it('初回未受信のときは警告を出さない', () => {
    expect(isIngestStale(undefined, 1_700_000_000_000)).toBe(false);
  });

  it('54時間未満なら警告しない（48時間でもまだ警告しない）', () => {
    const base = 1_700_000_000_000;
    expect(isIngestStale(base, base + 48 * 60 * 60 * 1000)).toBe(false);
    expect(isIngestStale(base, base + INGEST_STALE_MS - 1)).toBe(false);
  });

  it('54時間以上で警告する', () => {
    const base = 1_700_000_000_000;
    expect(isIngestStale(base, base + INGEST_STALE_MS)).toBe(true);
    expect(isIngestStale(base, base + 72 * 60 * 60 * 1000)).toBe(true);
  });
});

describe('isStalePreliminary (14日未確報の速報)', () => {
  it('確報済みは14日以上たっても対象外', () => {
    expect(isStalePreliminary(makeItem({ stage: 'confirmed', receivedDate: '2026-01-01' }), '2026-02-01')).toBe(false);
  });

  it('速報で13日経過は false、14日経過は true', () => {
    const prelim = makeItem({ stage: 'preliminary', date: '2026-01-01', receivedDate: '2026-01-01' });
    expect(isStalePreliminary(prelim, '2026-01-14')).toBe(false);
    expect(isStalePreliminary(prelim, '2026-01-15')).toBe(true);
  });
});

describe('matchesTransferKeyword (振替候補判定)', () => {
  it('全角半角や大文字小文字の違いを吸収して部分一致する', () => {
    expect(matchesTransferKeyword('ﾓﾊﾞｲﾙICﾁｬｰｼﾞ', ['モバイルIC'])).toBe(true);
    expect(matchesTransferKeyword('Sample Securities Tsumitate', ['securities'])).toBe(true);
    expect(matchesTransferKeyword('テストスーパー', ['モバイルIC', '証券'])).toBe(false);
  });

  it('空文字や空キーワード配列には一致しない', () => {
    expect(matchesTransferKeyword('', ['チャージ'])).toBe(false);
    expect(matchesTransferKeyword('チャージ', ['', '   '])).toBe(false);
  });
});

describe('activeUnparsedEvents (未読取通知のハッシュ重複排除・消去)', () => {
  it('確認済みのハッシュを除いて新しい順に返す', () => {
    const meta: IngestMeta = {
      unparsedEvents: {
        h1: { cardKey: 'card_1', receivedDate: '2026-01-05', reason: 'parse_failed', firstSeenAt: 100 },
        h2: { cardKey: 'card_2', receivedDate: '2026-01-07', reason: 'parse_failed', firstSeenAt: 200 },
        h3: { cardKey: 'card_1', receivedDate: '2026-01-06', reason: 'parse_failed', firstSeenAt: 150 },
      },
    };
    const active = activeUnparsedEvents(meta, ['h3']);
    expect(active.map((e) => e.hash)).toEqual(['h2', 'h1']);
  });
});

describe('pendingStatementsToRows', () => {
  it('確定済みを除き、振替語一致の利用を transfer にし、速報の14日経過フラグを付ける', () => {
    const rows = pendingStatementsToRows(
      [
        makeItem({ id: 'a', cardKey: 'card_1', date: '2026-01-02', receivedDate: '2026-01-02', merchant: '交通ICチャージ', type: 'use' }),
        makeItem({ id: 'b', cardKey: 'card_1', date: '2026-01-03', receivedDate: '2026-01-03', merchant: '交通ICチャージ', type: 'refund' }),
        makeItem({ id: 'c', cardKey: 'card_2', date: '2026-01-01', receivedDate: '2026-01-01', stage: 'preliminary', merchant: '' }),
        makeItem({ id: 'd', cardKey: 'card_1', status: 'confirmed' }),
        makeItem({ id: 'e', cardKey: 'card_1', date: '2026-01-04', status: 'ignored' }),
      ],
      ['交通IC'],
      '2026-01-15',
    );

    expect(rows).toHaveLength(4);
    expect(rows[0]).toMatchObject({
      line: AUTO_INGEST_LINE_BASE,
      pendingStatementId: 'c',
      source: AUTO_INGEST_SOURCE,
      stage: 'preliminary',
      stalePreliminary: true,
    });
    expect(rows[1]).toMatchObject({
      pendingStatementId: 'a',
      type: 'transfer',
    });
    // 返金は振替語に一致しても refund のまま
    expect(rows[2]).toMatchObject({
      pendingStatementId: 'b',
      type: 'refund',
    });
    expect(rows[3]).toMatchObject({
      pendingStatementId: 'e',
      pendingStatus: 'ignored',
    });
  });
});
