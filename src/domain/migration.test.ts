import { describe, expect, it } from 'vitest';
import { parseBackupJson, toBackupJson } from './backup';
import { cleanAppDataForBackup, compareVerificationSummaries, summarizeAppData } from './migration';
import type { AppData } from './types';

function sampleData(): AppData {
  return {
    accounts: [
      { id: 'bank-1', name: 'テスト銀行', type: 'bank', openingBalance: 100000, order: 0 },
      { id: 'card-1', name: 'テストカード', type: 'card', openingBalance: -5000, closingDay: 15, paymentDay: 10, paymentMonthOffset: 1, paymentAccountId: 'bank-1', order: 1 },
      { id: 'nisa-1', name: 'テストNISA', type: 'nisa', openingBalance: 30000, order: 2 },
    ],
    categories: [
      { id: 'cat-0', name: '食費', order: 0 },
      { id: 'cat-1', name: '交通費', order: 1 },
    ],
    tags: [{ id: 'tag-0', name: '通常', order: 0 }],
    incomeSources: [
      { id: 'src-salary', name: '給与', incomeType: 'salary', hasWithholding: true, order: 0 },
      { id: 'src-reimb', name: '立替精算', incomeType: 'reimbursement', hasWithholding: false, order: 1 },
    ],
    recurrings: [],
    quickButtons: [{ id: 'q-1', label: '食費', template: { kind: 'expense', categoryId: 'cat-0' }, order: 0 }],
    incomeWalls: [{ id: 'w-1', name: '目安', amount: 1030000, basis: 'salary', order: 0 }],
    transactions: [
      { id: 'tx-1', date: '2026-04-01', kind: 'expense', amount: 1200, accountId: 'card-1', categoryId: 'cat-0', tagId: 'tag-0', createdAt: 1 },
      { id: 'tx-2', date: '2026-04-03', kind: 'expense', refundOf: 'tx-1', amount: 200, accountId: 'card-1', categoryId: 'cat-0', tagId: 'tag-0', createdAt: 2 },
      { id: 'tx-3', date: '2026-04-05', kind: 'expense', amount: 3000, accountId: 'bank-1', categoryId: 'cat-1', tagId: 'tag-0', reimbursable: true, settledByTxId: 'tx-4', createdAt: 3 },
      { id: 'tx-4', date: '2026-04-10', kind: 'income', amount: 3000, accountId: 'bank-1', incomeSourceId: 'src-reimb', createdAt: 4 },
      { id: 'tx-5', date: '2026-04-25', kind: 'income', amount: 180000, gross: 200000, withholding: 20000, accountId: 'bank-1', incomeSourceId: 'src-salary', createdAt: 5 },
      { id: 'tx-6', date: '2026-04-26', kind: 'transfer', amount: 10000, points: 1000, accountId: 'card-1', toAccountId: 'nisa-1', createdAt: 6 },
      { id: 'tx-7', date: '2026-04-27', kind: 'adjustment', amount: -100, accountId: 'bank-1', createdAt: 7 },
    ],
  };
}

describe('migration verification & backup compatibility', () => {
  it('同一データなら件数・合計金額・残高・実質残高がすべて一致する', () => {
    const data = sampleData();
    const expected = summarizeAppData(data);
    const actual = summarizeAppData(data);
    const result = compareVerificationSummaries(expected, actual);

    expect(result.matched).toBe(true);
    expect(result.diffs).toEqual([]);
    expect(expected.counts.transactions).toBe(7);
    expect(expected.totals.expenseAmount).toBe(4200);
    expect(expected.totals.refundAmount).toBe(200);
    expect(expected.totals.incomeAmount).toBe(183000);
    expect(expected.totals.incomeGross).toBe(200000);
    expect(expected.totals.transferPoints).toBe(1000);
    expect(expected.totals.adjustmentAmount).toBe(-100);
    expect(expected.brokenRefundRefs).toBe(0);
    expect(expected.brokenSettledRefs).toBe(0);
  });

  it('1件欠落や金額ズレを正確に検出する', () => {
    const original = sampleData();
    const broken: AppData = {
      ...original,
      transactions: original.transactions.map((t) => (t.id === 'tx-1' ? { ...t, amount: 1500 } : t)),
    };
    const result = compareVerificationSummaries(summarizeAppData(original), summarizeAppData(broken));
    expect(result.matched).toBe(false);
    expect(result.diffs.some((d) => d.label === '支出合計')).toBe(true);
    expect(result.diffs.some((d) => d.label === '実質残高')).toBe(true);
  });

  it('同期メタを除去した JSON バックアップが元の parseBackupJson で完全復元できる', () => {
    const base = sampleData();
    const withMeta: AppData = {
      ...base,
      transactions: base.transactions.map((t) => ({ ...t, _updatedAt: 999, _updatedBy: 'dev-1' }) as typeof t),
      accounts: base.accounts.map((a) => ({ ...a, _updatedAt: 999, _updatedBy: 'dev-1' }) as typeof a),
    };
    const cleaned = cleanAppDataForBackup(withMeta);
    const json = toBackupJson(cleaned, '2026-04-30T00:00:00.000Z');
    expect(json).not.toContain('_updatedAt');
    expect(json).not.toContain('_updatedBy');

    const restored = parseBackupJson(json);
    const result = compareVerificationSummaries(summarizeAppData(base), summarizeAppData(restored));
    expect(result.matched).toBe(true);
  });
});
