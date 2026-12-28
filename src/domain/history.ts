import { monthOf } from './dates';
import { bookedDate } from './summary';
import type { AppData, Tx } from './types';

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
        ]
          .join(' ')
          .toLowerCase();
        for (const tok of tokens) {
          if (!haystack.includes(tok)) return false;
        }
      }
      return true;
    })
    .sort((a, b) => txEffectiveDate(b, filter.dateBasis).localeCompare(txEffectiveDate(a, filter.dateBasis)) || b.createdAt - a.createdAt);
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
