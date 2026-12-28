import { describe, expect, it } from 'vitest';
import { buildHistorySearchParams, filterHistory, parseHistorySearchParams, type HistoryFilter } from './history';
import type { AppData } from './types';

function fixture(): AppData {
  return {
    accounts: [
      { id: 'bank-1', name: 'テスト銀行', type: 'bank', openingBalance: 100000, order: 0 },
      { id: 'card-1', name: 'テストカード', type: 'card', openingBalance: 0, order: 1 },
    ],
    categories: [
      { id: 'cat-food', name: '食費', order: 0 },
      { id: 'cat-stay', name: '宿泊', order: 1 },
    ],
    tags: [
      { id: 'tag-normal', name: '通常', order: 0 },
      { id: 'tag-trip', name: '旅行', order: 1 },
    ],
    incomeSources: [{ id: 'src-salary', name: '給与', incomeType: 'salary', hasWithholding: false, order: 0 }],
    recurrings: [],
    quickButtons: [],
    incomeWalls: [],
    transactions: [
      { id: 't1', date: '2026-03-20', useDate: '2026-04-10', kind: 'expense', amount: 15000, accountId: 'card-1', categoryId: 'cat-stay', tagId: 'tag-trip', memo: '京都ホテル', createdAt: 1 },
      { id: 't2', date: '2026-04-02', kind: 'expense', amount: 850, accountId: 'card-1', categoryId: 'cat-food', tagId: 'tag-normal', memo: 'ランチ定食', createdAt: 2 },
      { id: 't3', date: '2026-04-05', kind: 'expense', amount: 3000, accountId: 'bank-1', categoryId: 'cat-food', tagId: 'tag-trip', reimbursable: true, memo: '出張懇親会', createdAt: 3 },
      { id: 't4', date: '2026-04-08', kind: 'expense', refundOf: 't1', amount: 5000, accountId: 'card-1', categoryId: 'cat-stay', tagId: 'tag-trip', useDate: '2026-04-10', memo: '一部キャンセル', createdAt: 4 },
      { id: 't5', date: '2026-04-25', kind: 'income', amount: 120000, accountId: 'bank-1', incomeSourceId: 'src-salary', memo: '4月分給与', createdAt: 5 },
    ],
  };
}

const baseFilter: HistoryFilter = {
  scope: 'month',
  month: '2026-04',
  dateBasis: 'date',
  kind: '',
  categoryId: '',
  tagId: '',
  accountId: '',
  incomeSourceId: '',
  query: '',
};

describe('history filtering & search params', () => {
  it('購入日基準と計上日基準で月またぎのホテル支出が正しく切り替わる', () => {
    const data = fixture();
    const byDate = filterHistory(data, { ...baseFilter, dateBasis: 'date' });
    expect(byDate.map((t) => t.id)).toEqual(['t5', 't4', 't3', 't2']);

    const byBooked = filterHistory(data, { ...baseFilter, dateBasis: 'booked' });
    expect(byBooked.map((t) => t.id)).toEqual(['t5', 't4', 't1', 't3', 't2']);
  });

  it('全期間検索・複数キーワード AND 検索・種別フィルタが動作する', () => {
    const data = fixture();
    const allHotel = filterHistory(data, { ...baseFilter, scope: 'all', query: '京都 15000' });
    expect(allHotel.map((t) => t.id)).toEqual(['t1']);

    const reimb = filterHistory(data, { ...baseFilter, scope: 'all', kind: 'reimbursable' });
    expect(reimb.map((t) => t.id)).toEqual(['t3']);

    const refunds = filterHistory(data, { ...baseFilter, scope: 'all', kind: 'refund' });
    expect(refunds.map((t) => t.id)).toEqual(['t4']);
  });

  it('URL クエリパラメータの往復で絞り込み条件が保持される', () => {
    const original: HistoryFilter = {
      scope: 'all',
      month: '2026-03',
      dateBasis: 'booked',
      kind: 'expense',
      categoryId: 'cat-stay',
      tagId: 'tag-trip',
      accountId: 'card-1',
      incomeSourceId: '',
      query: 'ホテル',
    };
    const qs = buildHistorySearchParams(original, '2026-04');
    const restored = parseHistorySearchParams(qs, '2026-04');
    expect(restored).toEqual(original);
  });
});
