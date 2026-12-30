import { tracksBalance, txEffect } from './balance';
import { monthOf } from './dates';
import { bookedDate } from './summary';
import { BOND_TYPE_LABEL, type Account, type AppData, type Tx } from './types';

export type HistoryScope = 'month' | 'all';
export type HistoryDateBasis = 'date' | 'booked';
export type HistoryKindFilter = '' | 'expense' | 'income' | 'transfer' | 'adjustment' | 'reimbursable' | 'refund';

export interface HistoryFilter {
  scope: HistoryScope;
  month: string;
  dateBasis: HistoryDateBasis;
  kind: HistoryKindFilter;
  categoryId: string;
  tagId: string;
  accountId: string;
  incomeSourceId: string;
  query: string;
}

const VALID_KINDS = new Set<HistoryKindFilter>(['', 'expense', 'income', 'transfer', 'adjustment', 'reimbursable', 'refund']);

export function txEffectiveDate(tx: Tx, basis: HistoryDateBasis): string {
  return basis === 'booked' && tx.kind === 'expense' ? bookedDate(tx) : tx.date;
}

/** 履歴画面の絞り込み・キーワード検索・並び替えを行う純粋関数。 */
export function filterHistory(data: AppData, filter: HistoryFilter): Tx[] {
  const accountNames = new Map(data.accounts.map((a) => [a.id, a.name.toLowerCase()]));
  const categoryNames = new Map(data.categories.map((c) => [c.id, c.name.toLowerCase()]));
  const tagNames = new Map(data.tags.map((t) => [t.id, t.name.toLowerCase()]));
  const sourceNames = new Map(data.incomeSources.map((s) => [s.id, s.name.toLowerCase()]));
  const tokens = filter.query
    .trim()
    .toLowerCase()
    .split(/[\s\u3000]+/)
    .filter(Boolean);

  return data.transactions
    .filter((tx) => {
      if (filter.scope === 'month') {
        const d = txEffectiveDate(tx, filter.dateBasis);
        if (monthOf(d) !== filter.month) return false;
      }
      if (filter.kind === 'reimbursable') {
        if (!tx.reimbursable) return false;
      } else if (filter.kind === 'refund') {
        if (!tx.refundOf) return false;
      } else if (filter.kind) {
        if (tx.kind !== filter.kind) return false;
      }
      if (filter.categoryId) {
        if (filter.categoryId === '__none__') {
          if (tx.kind !== 'expense' || tx.categoryId) return false;
        } else if (tx.categoryId !== filter.categoryId) {
          return false;
        }
      }
      if (filter.tagId) {
        if (filter.tagId === '__none__') {
          if (tx.kind !== 'expense' || tx.tagId) return false;
        } else if (tx.tagId !== filter.tagId) {
          return false;
        }
      }
      if (filter.accountId && tx.accountId !== filter.accountId && tx.toAccountId !== filter.accountId) {
        return false;
      }
      if (filter.incomeSourceId) {
        if (filter.incomeSourceId === '__none__') {
          if (tx.kind !== 'income' || tx.incomeSourceId) return false;
        } else if (tx.incomeSourceId !== filter.incomeSourceId) {
          return false;
        }
      }
      if (tokens.length > 0) {
        const haystack = [
          tx.memo ?? '',
          tx.date,
          tx.useDate ?? '',
          String(tx.amount),
          accountNames.get(tx.accountId) ?? '',
          tx.toAccountId ? (accountNames.get(tx.toAccountId) ?? '') : '',
          tx.categoryId ? (categoryNames.get(tx.categoryId) ?? '') : '',
          tx.tagId ? (tagNames.get(tx.tagId) ?? '') : '',
          tx.incomeSourceId ? (sourceNames.get(tx.incomeSourceId) ?? '') : '',
          tx.bondType ? BOND_TYPE_LABEL[tx.bondType] : '',
          tx.bondRate !== undefined ? String(tx.bondRate) : '',
          tx.bondMaturityDate ?? '',
        ]
          .join(' ')
          .toLowerCase();
        for (const tok of tokens) {
          if (!haystack.includes(tok)) return false;
        }
      }
      return true;
    })
    .sort(
      (a, b) =>
        txEffectiveDate(b, filter.dateBasis).localeCompare(txEffectiveDate(a, filter.dateBasis)) ||
        b.createdAt - a.createdAt ||
        b.id.localeCompare(a.id),
    );
}

export interface AccountPeriodSummary {
  /** 口座残高を増やす方向の合計（銀行なら入金・振替受取・返金、カードなら引落・返金、NISAなら積立額） */
  inflow: number;
  /** 口座残高を減らす方向の合計（銀行なら支出・出金振替、カードなら利用額・チャージ等） */
  outflow: number;
  /** 表示期間の純増減 (inflow - outflow) */
  net: number;
  /** 対象口座への積立・振替のうちポイント利用分の合計 */
  points: number;
}

/** 選択中の口座・カードに対する、表示対象取引の増減サマリーを計算する。 */
export function accountPeriodSummary(account: Account, txs: Tx[]): AccountPeriodSummary {
  let inflow = 0;
  let outflow = 0;
  let points = 0;
  for (const tx of txs) {
    const eff = txEffect(tx, account.id);
    if (eff > 0) inflow += eff;
    else if (eff < 0) outflow += -eff;
    if (tx.kind === 'transfer' && tx.toAccountId === account.id && tx.points) {
      points += tx.points;
    }
  }
  return { inflow, outflow, net: inflow - outflow, points };
}

/**
 * 口座・カードごとの取引後残高マップ（tx.id -> 取引後残高）。
 * 全取引を日付昇順・作成日時昇順・ID昇順（画面表示順の厳密な逆順）で累積するため、
 * 同日の複数取引も含めて表示順どおりの時点残高を返す。
 * カードは accountBalance と同様にマイナスが未払い額を表す。現金は残高を追わないため空マップを返す。
 */
export function accountRunningBalances(account: Account, allTxs: Tx[]): Map<string, number> {
  const balances = new Map<string, number>();
  if (!tracksBalance(account)) return balances;
  const relevant = allTxs
    .filter((tx) => tx.accountId === account.id || tx.toAccountId === account.id)
    .sort((a, b) => a.date.localeCompare(b.date) || a.createdAt - b.createdAt || a.id.localeCompare(b.id));
  let running = account.openingBalance;
  for (const tx of relevant) {
    running += txEffect(tx, account.id);
    balances.set(tx.id, running);
  }
  return balances;
}

export function parseHistorySearchParams(params: URLSearchParams, defaultMonth: string): HistoryFilter {
  const rawScope = params.get('scope');
  const rawMonth = params.get('month');
  const rawBasis = params.get('basis');
  const rawKind = (params.get('kind') ?? '') as HistoryKindFilter;
  return {
    scope: rawScope === 'all' ? 'all' : 'month',
    month: rawMonth && /^\d{4}-\d{2}$/.test(rawMonth) ? rawMonth : defaultMonth,
    dateBasis: rawBasis === 'booked' ? 'booked' : 'date',
    kind: VALID_KINDS.has(rawKind) ? rawKind : '',
    categoryId: params.get('cat') ?? '',
    tagId: params.get('tag') ?? '',
    accountId: params.get('acc') ?? '',
    incomeSourceId: params.get('src') ?? '',
    query: params.get('q') ?? '',
  };
}

export function buildHistorySearchParams(filter: Partial<HistoryFilter>, defaultMonth?: string): URLSearchParams {
  const params = new URLSearchParams();
  if (filter.scope === 'all') params.set('scope', 'all');
  if (filter.month && filter.month !== defaultMonth) params.set('month', filter.month);
  if (filter.dateBasis === 'booked') params.set('basis', 'booked');
  if (filter.kind) params.set('kind', filter.kind);
  if (filter.categoryId) params.set('cat', filter.categoryId);
  if (filter.tagId) params.set('tag', filter.tagId);
  if (filter.accountId) params.set('acc', filter.accountId);
  if (filter.incomeSourceId) params.set('src', filter.incomeSourceId);
  if (filter.query && filter.query.trim()) params.set('q', filter.query);
  return params;
}

export function historyLink(filter: Partial<HistoryFilter>): string {
  const qs = buildHistorySearchParams(filter).toString();
  return qs ? `/history?${qs}` : '/history';
}
