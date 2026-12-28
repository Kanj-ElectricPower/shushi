import { daysBetween } from './dates';
import type { RowType, StatementRow } from './statement';

export type PendingStatementStage = 'preliminary' | 'confirmed';
export type PendingStatementStatus = 'pending' | 'confirmed' | 'ignored';

export interface PendingStatement {
  id: string;
  cardKey: string;
  /** 利用日（YYYY-MM-DD） */
  date: string;
  /** メール受信日・日本時間（YYYY-MM-DD） */
  receivedDate: string;
  /** 金額（正の整数） */
  amount: number;
  type: 'use' | 'refund';
  merchant: string;
  stage: PendingStatementStage;
  status: PendingStatementStatus;
  sourceKeys: string[];
  preliminaryDate?: string;
  mergedPreliminary?: boolean;
  resolvedTxId?: string;
  createdAt: number;
  updatedAt: number;
}

export interface UnparsedEvent {
  cardKey: string;
  receivedDate: string;
  reason: string;
  firstSeenAt: number;
}

export interface ActiveUnparsedEvent extends UnparsedEvent {
  hash: string;
}

export interface IngestSummary {
  receivedCount: number;
  addedCount: number;
  mergedCount: number;
  skippedCount: number;
  unparsedCount: number;
}

export interface IngestMeta {
  lastReceivedAt?: number;
  lastRunAt?: string;
  lastSummary?: IngestSummary;
  unparsedEvents?: Record<string, UnparsedEvent>;
  updatedAt?: number;
}

export interface UserPrefs {
  transferKeywords: string[];
  dismissedUnparsedHashes: string[];
  updatedAt?: number;
}

export const EMPTY_USER_PREFS: UserPrefs = {
  transferKeywords: [],
  dismissedUnparsedHashes: [],
};

/** 毎日の実行時刻の前後を見込み、54時間届かないときに警告を出す */
export const INGEST_STALE_HOURS = 54;
export const INGEST_STALE_MS = INGEST_STALE_HOURS * 60 * 60 * 1000;

/** 確報が届かない速報に注意表示を付ける経過日数 */
export const STALE_PRELIMINARY_DAYS = 14;

/** 記録漏れチェック内で自動取り込み明細を識別する読み込み元 ID */
export const AUTO_INGEST_SOURCE = 'auto-ingest';

/** 貼り付けテキスト・明細ファイルと重ならない行番号の基準値 */
export const AUTO_INGEST_LINE_BASE = 5_000_000;

const normalizeText = (s: string) => s.normalize('NFKC').trim().toLowerCase();

/** 最後の自動取り込みから54時間以上経過していれば true（まだ一度も届いていない場合は false）。 */
export function isIngestStale(lastReceivedAt: number | undefined, nowMs: number): boolean {
  if (lastReceivedAt === undefined || !Number.isFinite(lastReceivedAt)) return false;
  return nowMs - lastReceivedAt >= INGEST_STALE_MS;
}

/** 14日たっても確報が来ない速報かどうか。 */
export function isStalePreliminary(
  item: Pick<PendingStatement, 'stage' | 'receivedDate' | 'date'>,
  todayDate: string,
): boolean {
  if (item.stage !== 'preliminary') return false;
  const baseDate = item.receivedDate || item.date;
  if (!baseDate) return false;
  return daysBetween(baseDate, todayDate) >= STALE_PRELIMINARY_DAYS;
}

/** 利用先が振替判定語（交通系ICチャージや証券積立など）に一致するか。 */
export function matchesTransferKeyword(merchant: string, keywords: string[]): boolean {
  const target = normalizeText(merchant);
  if (!target) return false;
  return keywords.some((raw) => {
    const kw = normalizeText(raw);
    return kw.length > 0 && target.includes(kw);
  });
}

/** 確認済み（消した通知）を除いた未読取メール一覧を新しい順で返す。 */
export function activeUnparsedEvents(
  meta: IngestMeta | undefined,
  dismissedHashes: string[],
): ActiveUnparsedEvent[] {
  const events = meta?.unparsedEvents;
  if (!events || typeof events !== 'object') return [];
  const dismissed = new Set(dismissedHashes);
  return Object.entries(events)
    .filter(([hash, ev]) => Boolean(hash) && !dismissed.has(hash) && Boolean(ev))
    .map(([hash, ev]) => ({
      hash,
      cardKey: ev.cardKey,
      receivedDate: ev.receivedDate,
      reason: ev.reason,
      firstSeenAt: ev.firstSeenAt,
    }))
    .sort((a, b) => b.receivedDate.localeCompare(a.receivedDate) || b.firstSeenAt - a.firstSeenAt);
}

/**
 * 自動取り込み済みの確認待ち明細を、記録漏れチェックの行形式へ変換する。
 * 確定済み（confirmed）は重複防止のためデータとして残しつつ候補には出さない。
 * 無視済み（ignored）は「無視した明細」から戻せるよう状態を保って渡す。
 */
export function pendingStatementsToRows(
  items: PendingStatement[],
  transferKeywords: string[],
  todayDate: string,
): StatementRow[] {
  const sorted = [...items]
    .filter((item) => item.status !== 'confirmed')
    .sort((a, b) => a.date.localeCompare(b.date) || a.createdAt - b.createdAt || a.id.localeCompare(b.id));

  return sorted.map((item, idx) => {
    const rowType: RowType =
      item.type === 'use' && matchesTransferKeyword(item.merchant, transferKeywords) ? 'transfer' : item.type;
    return {
      line: AUTO_INGEST_LINE_BASE + idx,
      label: item.cardKey,
      date: item.date,
      receivedDate: item.receivedDate,
      amount: item.amount,
      type: rowType,
      description: item.merchant,
      source: AUTO_INGEST_SOURCE,
      pendingStatementId: item.id,
      stage: item.stage,
      preliminaryDate: item.preliminaryDate,
      stalePreliminary: isStalePreliminary(item, todayDate),
      pendingStatus: item.status,
      ...(item.createdAt > 0 ? { importedAt: item.createdAt } : {}),
      ...(item.status === 'ignored' && item.updatedAt > 0 ? { ignoredAt: item.updatedAt } : {}),
    };
  });
}
