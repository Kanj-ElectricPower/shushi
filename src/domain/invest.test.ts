import { describe, expect, it } from 'vitest';
import { cardPaymentFor } from './balance';
import { addBusinessDays } from './holidays';
import { DEFAULT_INVEST_RULE, awaitingTrade, investSchedule, nextInvest, txSchedule } from './invest';
import { occurrences, pendingItems } from './recurring';
import type { Account, Recurring, Tx } from './types';

const card: Account = {
  id: 'card',
  name: 'カード',
  type: 'card',
  openingBalance: 0,
  order: 0,
  closingDay: 15,
  paymentDay: 10,
  paymentMonthOffset: 1,
  paymentAccountId: 'bank',
};
const bank: Account = { id: 'bank', name: '銀行', type: 'bank', openingBalance: 0, order: 1 };
const nisa: Account = { id: 'nisa', name: 'NISA', type: 'nisa', openingBalance: 0, order: 2 };
const accounts = [card, bank, nisa];

const plan = (partial: Partial<Recurring> = {}): Recurring => ({
  id: 'plan',
  name: '積立',
  freq: 'invest',
  day: 1,
  invest: DEFAULT_INVEST_RULE,
  startDate: '2026-10-01',
  active: true,
  skipped: [],
  order: 0,
  template: { kind: 'transfer', amount: 10000, accountId: 'card', toAccountId: 'nisa' },
  ...partial,
});

let seq = 0;
const tx = (partial: Partial<Tx>): Tx => ({
  id: `t${++seq}`,
  date: '2026-10-20',
  kind: 'transfer',
  amount: 10000,
  accountId: 'card',
  toAccountId: 'nisa',
  createdAt: seq,
  ...partial,
});

describe('営業日を数える', () => {
  it('前後に数え、起点が休業日でも起点から数える', () => {
    expect(addBusinessDays('2026-11-21', -1)).toBe('2026-11-20'); // 土曜を起点に前へ
    expect(addBusinessDays('2026-11-21', -4)).toBe('2026-11-17');
    expect(addBusinessDays('2026-11-02', 2)).toBe('2026-11-05'); // 11/3 文化の日を飛ばす
    expect(addBusinessDays('2027-01-06', 3)).toBe('2027-01-12'); // 1/11 成人の日を飛ばす
    expect(addBusinessDays('2026-12-30', 1)).toBe('2027-01-04'); // 年末年始
    expect(addBusinessDays('2026-11-20', 0)).toBe('2026-11-20');
  });
});

describe('カードの引落日', () => {
  it('利用日から締めと引落の回を求める', () => {
    expect(cardPaymentFor(card, '2026-10-20')).toEqual({ closingDate: '2026-11-15', dueDate: '2026-12-10', paymentDate: '2026-12-10' });
    expect(cardPaymentFor(card, '2026-11-15')?.paymentDate).toBe('2026-12-10');
    // 2027/1/10 は日曜、1/11 は成人の日
    expect(cardPaymentFor(card, '2026-11-20')).toEqual({ closingDate: '2026-12-15', dueDate: '2027-01-10', paymentDate: '2027-01-12' });
    expect(cardPaymentFor(bank, '2026-11-20')).toBeUndefined();
  });
});

describe('投信のカード積立の日程', () => {
  const row = (month: string) => {
    const s = investSchedule(DEFAULT_INVEST_RULE, month, card);
    return [s.deadline, s.pointsDate, s.chargeDate, s.orderDate, s.tradeDate, s.settleDate, s.paymentDate];
  };

  it('仕様のテストケースと一致する', () => {
    expect(row('2026-11')).toEqual(['2026-10-15', '2026-10-19', '2026-10-20', '2026-11-02', '2026-11-05', '2026-11-10', '2026-12-10']);
    expect(row('2026-12')).toEqual(['2026-11-17', '2026-11-19', '2026-11-20', '2026-12-01', '2026-12-03', '2026-12-08', '2027-01-12']);
    expect(row('2027-01')).toEqual(['2026-12-15', '2026-12-17', '2026-12-18', '2027-01-04', '2027-01-06', '2027-01-12', '2027-02-10']);
    expect(row('2027-02')).toEqual(['2027-01-15', '2027-01-19', '2027-01-20', '2027-02-01', '2027-02-03', '2027-02-08', '2027-03-10']);
  });

  it('連休をはさむ月', () => {
    // 2027/5: 5/1 土、5/3〜5/5 祝日 → 指定日 5/6
    const may = investSchedule(DEFAULT_INVEST_RULE, '2027-05', card);
    expect([may.orderDate, may.tradeDate, may.settleDate]).toEqual(['2027-05-06', '2027-05-10', '2027-05-13']);
    // 2026/9/21〜23 が連休 → 起点 9/21 から数える
    const oct = investSchedule(DEFAULT_INVEST_RULE, '2026-10', card);
    expect([oct.deadline, oct.pointsDate, oct.chargeDate]).toEqual(['2026-09-15', '2026-09-17', '2026-09-18']);
  });

  it('実際の約定日・受渡日で上書きする', () => {
    const s = investSchedule(DEFAULT_INVEST_RULE, '2026-12', card, { tradeDate: '2026-12-04' });
    expect([s.tradeDate, s.tradeActual, s.settleDate, s.settleActual]).toEqual(['2026-12-04', true, '2026-12-09', false]);
    const both = investSchedule(DEFAULT_INVEST_RULE, '2026-12', card, { tradeDate: '2026-12-04', settleDate: '2026-12-10' });
    expect([both.settleDate, both.settleActual]).toEqual(['2026-12-10', true]);
  });

  it('カード以外が移動元なら引落日はない', () => {
    expect(investSchedule(DEFAULT_INVEST_RULE, '2026-12').paymentDate).toBeUndefined();
  });
});

describe('投信のカード積立の予定', () => {
  it('カード利用日に「M月分」の予定を出す', () => {
    expect(pendingItems([plan()], accounts, [], '2026-11-19').map((p) => [p.date, p.recurringDate])).toEqual([
      ['2026-10-20', '2026-11-01'],
    ]);
    const items = pendingItems([plan()], accounts, [], '2026-11-20');
    expect(items.map((p) => [p.date, p.recurringDate])).toEqual([
      ['2026-10-20', '2026-11-01'],
      ['2026-11-20', '2026-12-01'],
    ]);
    expect(items[1].invest?.tradeDate).toBe('2026-12-03');
    expect(items[1].askPoints).toBe(true);
    expect(pendingItems([plan({ template: { ...plan().template, points: 500 } })], accounts, [], '2026-11-20')[0].askPoints).toBe(false);
    expect(occurrences(plan(), '2026-11-20')).toEqual(['2026-10-20', '2026-11-20']);
  });

  it('開始日より前・確定済み・スキップした回は出さない', () => {
    expect(pendingItems([plan({ startDate: '2026-10-21' })], accounts, [], '2026-11-20').map((p) => p.recurringDate)).toEqual(['2026-12-01']);
    const confirmed = tx({ date: '2026-10-20', recurringId: 'plan', recurringDate: '2026-11-01' });
    expect(pendingItems([plan()], accounts, [confirmed], '2026-11-20').map((p) => p.recurringDate)).toEqual(['2026-12-01']);
    expect(pendingItems([plan({ skipped: ['2026-11-01'] })], accounts, [], '2026-11-20').map((p) => p.recurringDate)).toEqual(['2026-12-01']);
  });

  it('次の回はカード利用日が今日より後の回', () => {
    expect(nextInvest(plan(), accounts, '2026-12-21')?.month).toBe('2027-02');
    expect(nextInvest(plan(), accounts, '2026-12-17')?.month).toBe('2027-01');
    expect(nextInvest(plan({ skipped: ['2027-02-01'] }), accounts, '2026-12-21')?.month).toBe('2027-03');
    expect(nextInvest(plan({ startDate: '2027-03-01' }), accounts, '2026-12-21')?.month).toBe('2027-04');
  });

  it('約定前の積立を数える(実績の約定日があればそれで判定)', () => {
    const recs = [plan()];
    const dec = tx({ date: '2026-11-20', amount: 10000, points: 500, recurringId: 'plan', recurringDate: '2026-12-01' });
    const manual = tx({ date: '2026-11-25', amount: 3000 });
    expect(txSchedule(dec, recs, accounts)?.paymentDate).toBe('2027-01-12');
    expect(awaitingTrade('nisa', recs, accounts, [dec, manual], '2026-12-02')).toEqual({ amount: 10000, firstTrade: '2026-12-03' });
    expect(awaitingTrade('nisa', recs, accounts, [dec, manual], '2026-12-03')).toEqual({ amount: 0, firstTrade: undefined });
    const late = { ...dec, tradeDate: '2026-12-07' };
    expect(awaitingTrade('nisa', recs, accounts, [late], '2026-12-03').amount).toBe(10000);
  });
});
