import { describe, expect, it } from 'vitest';
import { accountBalance } from './balance';
import {
  accountPeriodSummary,
  accountRunningBalances,
  buildHistorySearchParams,
  filterHistory,
  parseHistorySearchParams,
  type HistoryFilter,
} from './history';
import type { Account, AppData, Tx } from './types';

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

  it('口座・カード別の期間集計で振替・返金・ポイント積立・開始前記録を正しく扱う', () => {
    const bank: Account = { id: 'bank-1', name: '銀行', type: 'bank', openingBalance: 100000, order: 0 };
    const card: Account = { id: 'card-1', name: 'カード', type: 'card', openingBalance: -10000, order: 1 };
    const nisa: Account = { id: 'nisa-1', name: 'NISA', type: 'nisa', openingBalance: 50000, order: 2 };
    const txs: Tx[] = [
      { id: 'x1', date: '2026-04-01', kind: 'income', amount: 150000, accountId: 'bank-1', createdAt: 1 },
      { id: 'x2', date: '2026-04-05', kind: 'transfer', amount: 10000, accountId: 'bank-1', toAccountId: 'card-1', createdAt: 2 },
      { id: 'x3', date: '2026-04-10', kind: 'transfer', amount: 30000, points: 500, accountId: 'card-1', toAccountId: 'nisa-1', createdAt: 3 },
      { id: 'x4', date: '2026-04-12', kind: 'expense', amount: 4000, accountId: 'card-1', createdAt: 4 },
      { id: 'x5', date: '2026-04-15', kind: 'expense', refundOf: 'x4', amount: 1000, accountId: 'card-1', createdAt: 5 },
      { id: 'x6', date: '2026-04-16', kind: 'expense', amount: 9999, accountId: 'card-1', beforeStart: true, createdAt: 6 },
    ];

    expect(accountPeriodSummary(bank, txs)).toEqual({ inflow: 150000, outflow: 10000, net: 140000, points: 0 });
    // カード: 引落10000 + 返金1000 = 11000、利用はNISAの現金負担分29500 + 支出4000 = 33500（beforeStartは除外）
    expect(accountPeriodSummary(card, txs)).toEqual({ inflow: 11000, outflow: 33500, net: -22500, points: 0 });
    // NISA: 積立元本はポイント込み30000、うちポイント500
    expect(accountPeriodSummary(nisa, txs)).toEqual({ inflow: 30000, outflow: 0, net: 30000, points: 500 });
  });

  it('取引後残高の推移が前月累積・同日複数取引・開始前除外を含めて最終残高と一致する', () => {
    const bank: Account = { id: 'bank-1', name: '銀行', type: 'bank', openingBalance: 100000, order: 0 };
    const cash: Account = { id: 'cash-1', name: '現金', type: 'cash', openingBalance: 0, order: 1 };
    const txs: Tx[] = [
      { id: 'b1', date: '2026-03-28', kind: 'expense', amount: 2000, accountId: 'bank-1', createdAt: 1 },
      { id: 'b2', date: '2026-04-01', kind: 'income', amount: 50000, accountId: 'bank-1', createdAt: 2 },
      { id: 'b3', date: '2026-04-01', kind: 'expense', amount: 3000, accountId: 'bank-1', createdAt: 2 },
      { id: 'b4', date: '2026-04-05', kind: 'expense', amount: 5000, accountId: 'bank-1', beforeStart: true, createdAt: 4 },
      { id: 'c1', date: '2026-04-02', kind: 'expense', amount: 500, accountId: 'cash-1', createdAt: 5 },
    ];

    const map = accountRunningBalances(bank, txs);
    const data: AppData = { ...fixture(), accounts: [bank, cash], transactions: txs };
    const displayed = filterHistory(data, { ...baseFilter, scope: 'all', accountId: 'bank-1' });
    // 表示順（新しいものが上）では b4 -> b3 -> b2 -> b1 の順になり、下から上へ残高が連続する
    expect(displayed.map((t) => t.id)).toEqual(['b4', 'b3', 'b2', 'b1']);
    expect(map.get('b1')).toBe(98000);
    expect(map.get('b2')).toBe(148000);
    expect(map.get('b3')).toBe(145000);
    expect(map.get('b4')).toBe(145000);
    expect(map.get('b4')).toBe(accountBalance(bank, txs));
    expect(accountRunningBalances(cash, txs).size).toBe(0);
  });

  it('国債口座の購入・償還の期間集計、時点元本推移、国債詳細でのキーワード検索ができる', () => {
    const bank: Account = { id: 'bank-1', name: '銀行', type: 'bank', openingBalance: 200000, order: 0 };
    const bond: Account = { id: 'bond-1', name: '個人向け国債', type: 'bond', openingBalance: 10000, order: 1 };
    const txs: Tx[] = [
      {
        id: 'bd1',
        date: '2026-04-02',
        kind: 'transfer',
        amount: 100000,
        accountId: 'bank-1',
        toAccountId: 'bond-1',
        bondType: 'fixed5',
        bondRate: 0.85,
        bondMaturityDate: '2031-04-02',
        createdAt: 1,
      },
      {
        id: 'bd2',
        date: '2026-04-20',
        kind: 'transfer',
        amount: 30000,
        accountId: 'bond-1',
        toAccountId: 'bank-1',
        createdAt: 2,
      },
    ];
    expect(accountPeriodSummary(bond, txs)).toEqual({ inflow: 100000, outflow: 30000, net: 70000, points: 0 });
    const running = accountRunningBalances(bond, txs);
    expect(running.get('bd1')).toBe(110000);
    expect(running.get('bd2')).toBe(80000);
    expect(running.get('bd2')).toBe(accountBalance(bond, txs));

    const data: AppData = { ...fixture(), accounts: [bank, bond], transactions: txs };
    expect(filterHistory(data, { ...baseFilter, scope: 'all', query: '固定5年' }).map((t) => t.id)).toEqual(['bd1']);
    expect(filterHistory(data, { ...baseFilter, scope: 'all', query: '0.85' }).map((t) => t.id)).toEqual(['bd1']);
    expect(filterHistory(data, { ...baseFilter, scope: 'all', query: '2031-04-02' }).map((t) => t.id)).toEqual(['bd1']);
  });
});
