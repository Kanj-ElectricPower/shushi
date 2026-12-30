import { describe, expect, it } from 'vitest';
import { parseBackupJson, toBackupJson, toCsv } from './backup';
import {
  accountBalance,
  bankProjectedBalances,
  cardRecurringId,
  cardStatements,
  cardUnpaid,
  effectiveBalance,
  nextCardPayment,
  nisaPrincipalTotal,
  pointsInvested,
} from './balance';
import { isComplete, lastRecurringAmount, occurrences, pendingItems } from './recurring';
import { annualIncome, monthSummary, refundableAmount, refundsOf, taxableYear, unsettledReimbursables } from './summary';
import type { Account, AppData, IncomeSource, Recurring, Tx } from './types';

const bank: Account = { id: 'bank', name: '銀行', type: 'bank', openingBalance: 100000, order: 0 };
const ic: Account = { id: 'ic', name: 'Suica', type: 'ic', openingBalance: 0, order: 1 };
const nisa: Account = { id: 'nisa', name: 'NISA', type: 'nisa', openingBalance: 0, order: 2 };
const card: Account = {
  id: 'card',
  name: 'カード',
  type: 'card',
  openingBalance: 0,
  order: 3,
  closingDay: 15,
  paymentDay: 10,
  paymentMonthOffset: 1,
  paymentAccountId: 'bank',
  // 日付の計算そのものを確かめるため、休日のずらしは別のテストで扱う
  paymentShift: 'none',
};
const sources: IncomeSource[] = [
  { id: 'tokyu', name: 'バイト', incomeType: 'salary', hasWithholding: false, order: 0 },
  { id: 'ta', name: 'TA', incomeType: 'salary', hasWithholding: true, order: 1 },
  { id: 'spot', name: '副業', incomeType: 'misc', hasWithholding: false, order: 2 },
  { id: 'trip', name: '出張費精算', incomeType: 'reimbursement', hasWithholding: false, order: 3 },
  { id: 'allowance', name: 'お小遣い', incomeType: 'family', hasWithholding: false, order: 4 },
];

let seq = 0;
const tx = (partial: Partial<Tx> & Pick<Tx, 'date' | 'kind' | 'amount' | 'accountId'>): Tx => ({
  id: `t${++seq}`,
  createdAt: seq,
  ...partial,
});

describe('口座残高', () => {
  it('支出・収入・振替・調整を反映する', () => {
    const txs = [
      tx({ date: '2026-11-01', kind: 'income', amount: 30000, accountId: 'bank' }),
      tx({ date: '2026-11-02', kind: 'expense', amount: 1200, accountId: 'bank' }),
      tx({ date: '2026-11-03', kind: 'transfer', amount: 3000, accountId: 'bank', toAccountId: 'ic' }),
      tx({ date: '2026-11-04', kind: 'expense', amount: 500, accountId: 'ic' }),
      tx({ date: '2026-11-05', kind: 'adjustment', amount: -100, accountId: 'bank' }),
    ];
    expect(accountBalance(bank, txs)).toBe(100000 + 30000 - 1200 - 3000 - 100);
    expect(accountBalance(ic, txs)).toBe(2500);
  });
});

describe('NISAのポイント積立', () => {
  it('積立元本には全額、移動元にはポイント分を引いた額だけを反映する', () => {
    const txs = [
      tx({ date: '2026-11-05', kind: 'transfer', amount: 10000, points: 1500, accountId: 'bank', toAccountId: 'nisa' }),
      tx({ date: '2026-11-06', kind: 'transfer', amount: 10000, accountId: 'bank', toAccountId: 'nisa' }),
    ];
    expect(accountBalance(nisa, txs)).toBe(20000);
    expect(accountBalance(bank, txs)).toBe(100000 - 8500 - 10000);
    expect(pointsInvested(nisa, txs)).toBe(1500);
    const s = monthSummary(txs, sources, '2026-11');
    expect([s.income, s.expense, s.net]).toEqual([0, 0, 0]);
  });

  it('全額ポイントの積立は移動元なしで元本だけ増やす', () => {
    const txs = [tx({ date: '2026-11-05', kind: 'transfer', amount: 800, points: 800, accountId: '', toAccountId: 'nisa' })];
    expect(accountBalance(nisa, txs)).toBe(800);
    expect(accountBalance(bank, txs)).toBe(100000);
    expect(pointsInvested(nisa, txs)).toBe(800);
  });

  it('クレカ積立のポイント分はカードの利用額・引落額に入れない', () => {
    const txs = [tx({ date: '2026-11-01', kind: 'transfer', amount: 30000, points: 1200, accountId: 'card', toAccountId: 'nisa' })];
    expect(cardUnpaid(card, txs)).toBe(28800);
    expect(cardStatements(card, txs, '2026-11-15').map((st) => st.amount)).toEqual([28800]);
    expect(accountBalance(nisa, txs)).toBe(30000);
  });

  it('全額ポイントの定期予定だけは移動元なしで確定できる', () => {
    expect(isComplete({ kind: 'transfer', amount: 500, points: 500, toAccountId: 'nisa' })).toBe(true);
    expect(isComplete({ kind: 'transfer', amount: 500, points: 100, toAccountId: 'nisa' })).toBe(false);
    expect(isComplete({ kind: 'transfer', amount: 500, points: 100, accountId: 'bank', toAccountId: 'nisa' })).toBe(true);
  });
});

describe('クレジットカード', () => {
  const txs = [
    tx({ date: '2026-10-20', kind: 'expense', amount: 4000, accountId: 'card', categoryId: 'food' }),
    tx({ date: '2026-11-15', kind: 'expense', amount: 6000, accountId: 'card', categoryId: 'food' }),
    tx({ date: '2026-11-16', kind: 'expense', amount: 900, accountId: 'card', categoryId: 'food' }),
    tx({ date: '2026-11-16', kind: 'transfer', amount: 2000, accountId: 'card', toAccountId: 'ic' }),
  ];

  it('締め期間ごとに利用額をまとめ、引落日を求める', () => {
    const statements = cardStatements(card, txs, '2026-11-20');
    expect(statements.map((s) => [s.closingDate, s.paymentDate, s.amount])).toEqual([
      ['2026-10-15', '2026-11-10', 0],
      ['2026-11-15', '2026-12-10', 10000],
      ['2026-12-15', '2027-01-10', 2900],
    ]);
    expect(nextCardPayment(card, txs, '2026-11-20')?.amount).toBe(10000);
  });

  it('月末締め・翌々月払いを扱える', () => {
    const monthEnd: Account = { ...card, closingDay: 31, paymentDay: 4, paymentMonthOffset: 2 };
    const s = cardStatements(monthEnd, [tx({ date: '2027-02-28', kind: 'expense', amount: 100, accountId: 'card' })], '2027-02-28');
    expect(s.map((x) => [x.closingDate, x.paymentDate])).toEqual([['2027-02-28', '2027-04-04']]);
  });

  it('引落は振替なので支出を二重計上せず、未払いが消える', () => {
    const payment = tx({
      date: '2026-12-10',
      kind: 'transfer',
      amount: 10000,
      accountId: 'bank',
      toAccountId: 'card',
      recurringId: cardRecurringId('card'),
      recurringDate: '2026-12-10',
    });
    const all = [...txs, payment];
    expect(cardUnpaid(card, txs)).toBe(12900);
    expect(cardUnpaid(card, all)).toBe(2900);
    expect(accountBalance(bank, all)).toBe(90000);
    expect(monthSummary(all, sources, '2026-12').expense).toBe(0);
    expect(monthSummary(all, sources, '2026-11').expense).toBe(6900);
    expect(cardStatements(card, all, '2026-12-10').find((s) => s.paymentDate === '2026-12-10')?.paid).toBe(true);
    expect(nextCardPayment(card, all, '2026-12-10')?.paymentDate).toBe('2027-01-10');
  });

  it('「＋」から手入力した引落も引落済みとして扱い、予定を二重に出さない', () => {
    const manual = tx({ date: '2026-12-11', kind: 'transfer', amount: 10000, accountId: 'bank', toAccountId: 'card' });
    expect(pendingItems([], [card], txs, '2026-12-12').length).toBe(1);
    expect(pendingItems([], [card], [...txs, manual], '2026-12-12')).toEqual([]);
    expect(nextCardPayment(card, [...txs, manual], '2026-12-12')?.paymentDate).toBe('2027-01-10');
    // 引落日から離れた日の振替は、その回の引落とはみなさない
    const far = tx({ date: '2026-11-25', kind: 'transfer', amount: 10000, accountId: 'bank', toAccountId: 'card' });
    expect(pendingItems([], [card], [...txs, far], '2026-12-12').length).toBe(1);
  });
});

describe('実質残高', () => {
  const qr: Account = { id: 'qr', name: 'QR決済', type: 'qr', openingBalance: 5000, order: 4 };
  const cash: Account = { id: 'cash', name: '現金', type: 'cash', openingBalance: 0, order: 5 };
  // 記録開始時点で未払いが20,000円あるカード
  const card2: Account = { ...card, id: 'card2', name: 'カード2', openingBalance: -20000, order: 6 };
  const bond: Account = { id: 'bond', name: '個人向け国債', type: 'bond', openingBalance: 0, order: 7 };
  const accounts = [bank, ic, nisa, card, qr, cash, card2];

  it('銀行・交通系IC・QR決済の残高から全カードの未払いを引き、NISAと現金は含めない', () => {
    const txs = [
      tx({ date: '2026-11-01', kind: 'income', amount: 30000, accountId: 'cash' }),
      tx({ date: '2026-11-02', kind: 'transfer', amount: 10000, accountId: 'bank', toAccountId: 'nisa' }),
      tx({ date: '2026-11-03', kind: 'transfer', amount: 3000, accountId: 'bank', toAccountId: 'ic' }),
      tx({ date: '2026-11-04', kind: 'expense', amount: 600, accountId: 'qr' }),
      tx({ date: '2026-11-05', kind: 'expense', amount: 4000, accountId: 'card' }),
    ];
    // 銀行 87,000 + IC 3,000 + QR 4,400 − (カード 4,000 + カード2 20,000)
    expect(effectiveBalance(accounts, txs)).toEqual({ money: 94400, bond: 0, unpaid: 24000, net: 70400 });
  });

  it('カードを使った時点で減り、カードでのチャージと引き落としでは変わらない', () => {
    const net = (txs: Tx[]) => effectiveBalance(accounts, txs).net;
    const use = tx({ date: '2026-11-10', kind: 'expense', amount: 7000, accountId: 'card' });
    const charge = tx({ date: '2026-11-11', kind: 'transfer', amount: 2000, accountId: 'card', toAccountId: 'ic' });
    const payment = tx({ date: '2026-12-10', kind: 'transfer', amount: 9000, accountId: 'bank', toAccountId: 'card' });
    expect(net([])).toBe(85000);
    expect(net([use])).toBe(78000);
    expect(net([use, charge])).toBe(78000);
    expect(net([use, charge, payment])).toBe(78000);
    expect(effectiveBalance(accounts, [use, charge, payment])).toEqual({ money: 98000, bond: 0, unpaid: 20000, net: 78000 });
  });

  it('NISAのクレカ積立は、ポイント分を引いたカードの利用額だけ減る', () => {
    const invest = tx({ date: '2026-11-20', kind: 'transfer', amount: 10000, points: 500, accountId: 'card', toAccountId: 'nisa' });
    expect(effectiveBalance(accounts, [invest])).toEqual({ money: 105000, bond: 0, unpaid: 29500, net: 75500 });
  });

  it('国債の購入と償還・途中解約は通常の預金と区別しつつ元本を実質残高に含める', () => {
    const withBond = [...accounts, bond];
    const buy = tx({
      date: '2026-11-15',
      kind: 'transfer',
      amount: 50000,
      accountId: 'bank',
      toAccountId: 'bond',
      bondType: 'fixed5',
      bondRate: 0.75,
      bondMaturityDate: '2031-11-15',
    });
    const redeem = tx({ date: '2027-12-01', kind: 'transfer', amount: 20000, accountId: 'bond', toAccountId: 'bank' });
    // 購入後: 銀行 50,000 + QR 5,000 = 55,000、国債 50,000、未払い 20,000 → 実質残高は変わらず 85,000
    expect(effectiveBalance(withBond, [buy])).toEqual({ money: 55000, bond: 50000, unpaid: 20000, net: 85000 });
    expect(accountBalance(bond, [buy])).toBe(50000);
    // 途中解約後: 銀行 70,000 + QR 5,000 = 75,000、国債 30,000、未払い 20,000 → 実質残高は変わらず 85,000
    expect(effectiveBalance(withBond, [buy, redeem])).toEqual({ money: 75000, bond: 30000, unpaid: 20000, net: 85000 });
    expect(accountBalance(bond, [buy, redeem])).toBe(30000);
  });

  it('未払いが残高を上回ればマイナスになり、使わなくなった口座・カード・国債は含めない', () => {
    expect(effectiveBalance([{ ...bank, openingBalance: 15000 }, card2], []).net).toBe(-5000);
    expect(
      effectiveBalance([bank, { ...qr, archived: true }, { ...card2, archived: true }, { ...bond, openingBalance: 50000, archived: true }], []),
    ).toEqual({ money: 100000, bond: 0, unpaid: 0, net: 100000 });
  });

  it('NISA積立元本の合計は有効なNISA口座だけを合算し、ポイント利用分も含める', () => {
    const nisa2: Account = { id: 'nisa2', name: 'NISA2', type: 'nisa', openingBalance: 20000, order: 8 };
    const archivedNisa: Account = { id: 'nisa3', name: '旧NISA', type: 'nisa', openingBalance: 50000, archived: true, order: 9 };
    const txs = [
      tx({ date: '2026-11-10', kind: 'transfer', amount: 30000, points: 500, accountId: 'card', toAccountId: 'nisa' }),
      tx({ date: '2026-11-15', kind: 'transfer', amount: 10000, accountId: 'bank', toAccountId: 'nisa2' }),
    ];
    expect(nisaPrincipalTotal([bank, nisa, nisa2, archivedNisa, bond], txs)).toBe(60000);
  });
});

describe('銀行口座ごとの見込み残高', () => {
  const bank2: Account = { id: 'bank2', name: '銀行2', type: 'bank', openingBalance: 30000, order: 4 };
  const bank3: Account = { id: 'bank3', name: '銀行3', type: 'bank', openingBalance: 50000, order: 5 };
  const qr: Account = { id: 'qr', name: 'QR決済', type: 'qr', openingBalance: 5000, order: 6 };
  const cash: Account = { id: 'cash', name: '現金', type: 'cash', openingBalance: 0, order: 7 };
  const bond: Account = { id: 'bond', name: '個人向け国債', type: 'bond', openingBalance: 50000, order: 11 };
  const card2: Account = { ...card, id: 'card2', name: 'カード2', openingBalance: -20000, paymentAccountId: 'bank', order: 8 };
  const card3: Account = { ...card, id: 'card3', name: 'カード3', openingBalance: -5000, paymentAccountId: 'bank2', order: 9 };
  const unassignedCard: Account = { ...card, id: 'card4', name: '未設定カード', openingBalance: -3000, paymentAccountId: undefined, order: 10 };

  it('引落口座ごとに紐づく全カードの未払い額を差し引き、銀行以外(国債含む)は含めない', () => {
    const accounts = [bank, ic, nisa, bond, card, bank2, bank3, qr, cash, card2, card3];
    const txs = [
      tx({ date: '2026-11-05', kind: 'expense', amount: 4000, accountId: 'card' }),
      tx({ date: '2026-11-10', kind: 'transfer', amount: 10000, points: 500, accountId: 'card2', toAccountId: 'nisa' }),
      tx({ date: '2026-11-20', kind: 'expense', amount: 30000, accountId: 'card3' }),
      tx({ date: '2026-12-10', kind: 'transfer', amount: 4000, accountId: 'bank', toAccountId: 'card' }),
    ];
    const result = bankProjectedBalances(accounts, txs);
    expect(result.unassignedCards).toEqual([]);
    expect(
      result.banks.map((b) => ({
        id: b.bank.id,
        balance: b.balance,
        unpaid: b.unpaid,
        projected: b.projected,
        cards: b.cards.map((c) => [c.card.id, c.unpaid]),
      })),
    ).toEqual([
      // 銀行: 残高 96,000 − (カード 0 + カード2 29,500) = 66,500
      { id: 'bank', balance: 96000, unpaid: 29500, projected: 66500, cards: [['card', 0], ['card2', 29500]] },
      // 銀行2: 残高 30,000 − カード3 35,000 = -5,000(残高不足見込み)
      { id: 'bank2', balance: 30000, unpaid: 35000, projected: -5000, cards: [['card3', 35000]] },
      // 銀行3: 紐づくカードなし
      { id: 'bank3', balance: 50000, unpaid: 0, projected: 50000, cards: [] },
    ]);
  });

  it('引落口座が未設定またはアーカイブ済みのカードは未割当に入り、使わなくなった口座・カードは除く', () => {
    const archivedBank: Account = { ...bank2, archived: true };
    const archivedCard: Account = { ...card2, archived: true };
    const result = bankProjectedBalances([bank, archivedBank, card, archivedCard, card3, unassignedCard], []);
    expect(result.banks.map((b) => ({ id: b.bank.id, unpaid: b.unpaid, projected: b.projected }))).toEqual([
      { id: 'bank', unpaid: 0, projected: 100000 },
    ]);
    expect(result.unassignedCards.map((c) => [c.card.id, c.unpaid])).toEqual([
      ['card3', 5000],
      ['card4', 3000],
    ]);
  });
});

describe('月次収支', () => {
  it('振替(NISA積立・国債購入・チャージ)は収支に入れない', () => {
    const bond: Account = { id: 'bond', name: '国債', type: 'bond', openingBalance: 0, order: 7 };
    const txs = [
      tx({ date: '2026-11-05', kind: 'transfer', amount: 10000, accountId: 'bank', toAccountId: 'nisa' }),
      tx({ date: '2026-11-06', kind: 'transfer', amount: 3000, accountId: 'bank', toAccountId: 'ic' }),
      tx({ date: '2026-11-07', kind: 'transfer', amount: 50000, accountId: 'bank', toAccountId: 'bond', bondType: 'fixed3', bondRate: 0.6 }),
    ];
    const s = monthSummary(txs, sources, '2026-11');
    expect([s.income, s.expense, s.net]).toEqual([0, 0, 0]);
    expect(accountBalance(nisa, txs)).toBe(10000);
    expect(accountBalance(bond, txs)).toBe(50000);
  });

  it('カテゴリ別・目的タグ別に集計する', () => {
    const txs = [
      tx({ date: '2026-11-01', kind: 'expense', amount: 1000, accountId: 'bank', categoryId: 'food', tagId: 'social' }),
      tx({ date: '2026-11-02', kind: 'expense', amount: 500, accountId: 'bank', categoryId: 'food', tagId: 'normal' }),
      tx({ date: '2026-11-03', kind: 'expense', amount: 300, accountId: 'ic', categoryId: 'transit', tagId: 'social' }),
      tx({ date: '2026-12-01', kind: 'expense', amount: 9999, accountId: 'bank', categoryId: 'food', tagId: 'social' }),
      tx({ date: '2026-11-20', kind: 'income', amount: 10000, accountId: 'bank', incomeSourceId: 'allowance' }),
    ];
    const s = monthSummary(txs, sources, '2026-11');
    expect(Object.fromEntries(s.byCategory)).toEqual({ food: 1500, transit: 300 });
    expect(Object.fromEntries(s.byTag)).toEqual({ social: 1300, normal: 500 });
    expect(s.net).toBe(10000 - 1800);
  });

  it('計上日のある支出は計上日の月に数え、残高とカード引落は購入日のまま', () => {
    const hotel = tx({ date: '2026-11-10', useDate: '2026-12-20', kind: 'expense', amount: 12000, accountId: 'card', categoryId: 'travel', tagId: 'trip' });
    const lunch = tx({ date: '2026-11-11', useDate: '2026-11-11', kind: 'expense', amount: 800, accountId: 'bank', categoryId: 'food' });
    const nov = monthSummary([hotel, lunch], sources, '2026-11');
    const dec = monthSummary([hotel, lunch], sources, '2026-12');
    expect([nov.expense, dec.expense]).toEqual([800, 12000]);
    expect(Object.fromEntries(dec.byCategory)).toEqual({ travel: 12000 });
    expect(Object.fromEntries(dec.byTag)).toEqual({ trip: 12000 });
    expect(cardUnpaid(card, [hotel])).toBe(12000);
    expect(cardStatements(card, [hotel], '2026-11-30').find((s) => s.amount > 0)?.paymentDate).toBe('2026-12-10');
  });

  it('返金は元の支出の計上月から差し引き、カードには返金日の明細で戻す', () => {
    const hotel = tx({ id: 'hotel', date: '2026-11-10', useDate: '2026-12-20', kind: 'expense', amount: 12000, accountId: 'card', categoryId: 'travel', tagId: 'trip' });
    // 締め(11/15)を過ぎてからキャンセルし、キャンセル料3,000円を引いて返金
    const refund = tx({ date: '2026-11-25', useDate: '2026-12-20', refundOf: 'hotel', kind: 'expense', amount: 9000, accountId: 'card', categoryId: 'travel', tagId: 'trip' });
    const txs = [hotel, refund];
    const dec = monthSummary(txs, sources, '2026-12');
    expect([dec.expense, dec.net]).toEqual([3000, -3000]);
    expect(Object.fromEntries(dec.byCategory)).toEqual({ travel: 3000 });
    expect(monthSummary(txs, sources, '2026-11').expense).toBe(0);
    expect(cardUnpaid(card, txs)).toBe(3000);
    const statements = cardStatements(card, txs, '2026-12-31');
    expect(statements.find((s) => s.paymentDate === '2026-12-10')?.amount).toBe(12000);
    expect(statements.find((s) => s.paymentDate === '2027-01-10')?.amount).toBe(-9000);
    expect(refundsOf(txs, 'hotel')).toEqual([refund]);
    expect(refundableAmount(txs, hotel)).toBe(3000);
    expect(refundableAmount(txs, hotel, refund.id)).toBe(12000);
  });

  it('記録開始前に払った支出は残高を動かさず計上月に数え、返金はカードに戻す', () => {
    const hotel = tx({ id: 'prepaid', date: '2026-10-20', useDate: '2026-12-20', kind: 'expense', amount: 20000, accountId: 'card', categoryId: 'travel', beforeStart: true });
    expect(accountBalance(card, [hotel])).toBe(0);
    expect(cardStatements(card, [hotel], '2026-12-31')).toEqual([]);
    expect(monthSummary([hotel], sources, '2026-12').expense).toBe(20000);
    expect(monthSummary([hotel], sources, '2026-10').expense).toBe(0);
    const refund = tx({ date: '2026-11-25', useDate: '2026-12-20', refundOf: 'prepaid', kind: 'expense', amount: 16000, accountId: 'card', categoryId: 'travel' });
    expect(monthSummary([hotel, refund], sources, '2026-12').expense).toBe(4000);
    expect(cardUnpaid(card, [hotel, refund])).toBe(-16000);
    expect(cardStatements(card, [hotel, refund], '2026-12-31').find((s) => s.paymentDate === '2027-01-10')?.amount).toBe(-16000);
  });

  it('立替への返金は収支に入れず、口座には戻す', () => {
    const trip = tx({ id: 'trip1', date: '2026-11-01', kind: 'expense', amount: 5000, accountId: 'bank', categoryId: 'travel', reimbursable: true });
    const refund = tx({ date: '2026-11-03', refundOf: 'trip1', kind: 'expense', amount: 5000, accountId: 'bank', categoryId: 'travel' });
    expect(monthSummary([trip, refund], sources, '2026-11').expense).toBe(0);
    expect(accountBalance(bank, [trip, refund])).toBe(100000);
    expect(unsettledReimbursables([trip, refund]).map((t) => t.id)).toEqual(['trip1']);
  });

  it('立替と精算は除外し、差額だけ精算月に残す', () => {
    const income = tx({ date: '2026-12-05', kind: 'income', amount: 15000, accountId: 'bank', incomeSourceId: 'trip' });
    const txs = [
      tx({ date: '2026-11-10', kind: 'expense', amount: 12000, accountId: 'card', reimbursable: true, settledByTxId: income.id }),
      tx({ date: '2026-11-11', kind: 'expense', amount: 2000, accountId: 'ic', reimbursable: true, settledByTxId: income.id }),
      tx({ date: '2026-11-12', kind: 'expense', amount: 800, accountId: 'ic', reimbursable: true }),
      income,
    ];
    expect(monthSummary(txs, sources, '2026-11').net).toBe(0);
    const dec = monthSummary(txs, sources, '2026-12');
    expect([dec.income, dec.reimbursementDiff, dec.net]).toEqual([0, 1000, 1000]);
    expect(unsettledReimbursables(txs).map((t) => t.amount)).toEqual([800]);
  });

  it('不明金の調整を収支に含める', () => {
    const s = monthSummary([tx({ date: '2026-11-30', kind: 'adjustment', amount: -350, accountId: 'bank' })], sources, '2026-11');
    expect([s.adjustment, s.net]).toEqual([-350, -350]);
  });
});

describe('年間所得', () => {
  it('収入源別・所得区分別に額面と源泉徴収額を合計する', () => {
    const txs = [
      tx({ date: '2026-01-25', kind: 'income', amount: 50000, accountId: 'bank', incomeSourceId: 'tokyu' }),
      tx({ date: '2026-02-25', kind: 'income', amount: 9694, accountId: 'bank', incomeSourceId: 'ta', gross: 10000, withholding: 306 }),
      tx({ date: '2026-03-01', kind: 'income', amount: 4000, accountId: 'bank', incomeSourceId: 'spot' }),
      tx({ date: '2025-12-25', kind: 'income', amount: 70000, accountId: 'bank', incomeSourceId: 'tokyu' }),
      tx({ date: '2026-04-01', kind: 'income', amount: 12500, accountId: 'bank', incomeSourceId: 'trip' }),
    ];
    const a = annualIncome(txs, sources, 2026);
    expect(a.rows.map((r) => [r.sourceId, r.gross, r.withholding, r.net])).toEqual([
      ['tokyu', 50000, 0, 50000],
      ['ta', 10000, 306, 9694],
      ['spot', 4000, 0, 4000],
    ]);
    expect(a.byType.get('salary')).toEqual({ gross: 60000, withholding: 306, net: 59694 });
    expect(a.byType.get('misc')?.gross).toBe(4000);
  });
});

describe('定期予定', () => {
  const rec = (partial: Partial<Recurring>): Recurring => ({
    id: 'r',
    name: 'お小遣い',
    freq: 'monthly',
    day: 20,
    startDate: '2026-11-01',
    active: true,
    skipped: [],
    order: 0,
    template: { kind: 'income', amount: 10000, accountId: 'bank', incomeSourceId: 'allowance' },
    ...partial,
  });

  it('毎月・毎週・毎年の予定日を求める', () => {
    expect(occurrences(rec({}), '2027-01-19')).toEqual(['2026-11-20', '2026-12-20']);
    expect(occurrences(rec({ day: 31, startDate: '2027-01-31' }), '2027-03-31')).toEqual(['2027-01-31', '2027-02-28', '2027-03-31']);
    expect(occurrences(rec({ freq: 'weekly', day: 5, startDate: '2026-11-16' }), '2026-11-30')).toEqual(['2026-11-20', '2026-11-27']);
    expect(occurrences(rec({ freq: 'yearly', month: 4, day: 1, startDate: '2026-01-01' }), '2027-12-31')).toEqual(['2026-04-01', '2027-04-01']);
    expect(occurrences(rec({ startDate: '2026-11-21' }), '2026-12-19')).toEqual([]);
  });

  it('確定・スキップした回は未確定に出さない', () => {
    const r = rec({ skipped: ['2026-12-20'] });
    const confirmed = tx({ date: '2026-11-21', kind: 'income', amount: 10000, accountId: 'bank', recurringId: 'r', recurringDate: '2026-11-20' });
    expect(pendingItems([r], [], [], '2027-01-20').map((p) => p.date)).toEqual(['2026-11-20', '2027-01-20']);
    expect(pendingItems([r], [], [confirmed], '2027-01-20').map((p) => p.date)).toEqual(['2027-01-20']);
    expect(pendingItems([rec({ active: false })], [], [], '2027-01-20')).toEqual([]);
  });

  it('カードの引落予定を引落日に出す', () => {
    const txs = [tx({ date: '2026-11-10', kind: 'expense', amount: 5000, accountId: 'card' })];
    expect(pendingItems([], [card], txs, '2026-12-09')).toEqual([]);
    const [item] = pendingItems([], [card], txs, '2026-12-10');
    expect(item.template).toEqual({ kind: 'transfer', amount: 5000, accountId: 'bank', toAccountId: 'card' });
    expect(isComplete(item.template)).toBe(true);
  });

  it('口座が未設定のテンプレートはそのまま確定できない', () => {
    expect(isComplete({ kind: 'transfer', amount: 10000, toAccountId: 'nisa' })).toBe(false);
    expect(isComplete({ kind: 'expense', amount: 980, accountId: 'card', categoryId: 'subs' })).toBe(true);
  });
});

describe('バックアップ', () => {
  const data: AppData = {
    accounts: [bank],
    transactions: [tx({ date: '2026-11-01', kind: 'expense', amount: 1200, accountId: 'bank', categoryId: 'food', memo: 'ランチ, "A"定食' })],
    categories: [{ id: 'food', name: '食費', order: 0 }],
    tags: [],
    incomeSources: sources,
    recurrings: [],
    quickButtons: [],
    incomeWalls: [{ id: 'w', name: '税の壁', amount: 1600000, basis: 'salary', order: 0 }],
  };

  it('書き出したJSONを読み戻せる', () => {
    expect(parseBackupJson(toBackupJson(data, '2026-11-16T00:00:00Z'))).toEqual(data);
  });

  it('別形式のファイルを拒否する', () => {
    expect(() => parseBackupJson('{"foo":1}')).toThrow();
    expect(() => parseBackupJson(JSON.stringify({ app: 'balance-of-payment', version: 1, accounts: [] }))).toThrow();
  });

  it('CSVは名称に変換し、カンマと引用符をエスケープする', () => {
    const lines = toCsv(data).split('\r\n');
    expect(lines[1]).toBe('2026-11-01,支出,1200,,銀行,,食費,,,,,,,,,"ランチ, ""A""定食",,,');
  });
});

describe('年間の課税対象収入', () => {
  it('1〜12月に入金された給与・雑所得だけを月別に数える', () => {
    const txs = [
      tx({ date: '2027-01-25', kind: 'income', amount: 50000, accountId: 'bank', incomeSourceId: 'tokyu' }),
      tx({ date: '2027-01-31', kind: 'income', amount: 9694, accountId: 'bank', incomeSourceId: 'ta', gross: 10000, withholding: 306 }),
      tx({ date: '2027-03-10', kind: 'income', amount: 4000, accountId: 'bank', incomeSourceId: 'spot' }),
      tx({ date: '2027-04-20', kind: 'income', amount: 10000, accountId: 'bank', incomeSourceId: 'allowance' }),
      tx({ date: '2027-05-01', kind: 'income', amount: 12500, accountId: 'bank', incomeSourceId: 'trip' }),
      tx({ date: '2027-06-25', kind: 'income', amount: 9694, accountId: 'bank', incomeSourceId: 'ta' }),
      tx({ date: '2026-12-25', kind: 'income', amount: 70000, accountId: 'bank', incomeSourceId: 'tokyu' }),
      tx({ date: '2028-01-05', kind: 'income', amount: 70000, accountId: 'bank', incomeSourceId: 'tokyu' }),
    ];
    const y = taxableYear(txs, sources, 2027);
    expect([y.salary, y.misc, y.taxable, y.withholding]).toEqual([69694, 4000, 73694, 306]);
    expect(y.months[0]).toEqual({ month: 1, salary: 60000, misc: 0 });
    expect(y.months[2]).toEqual({ month: 3, salary: 0, misc: 4000 });
    expect(y.rows.map((r) => [r.sourceId, r.gross])).toEqual([
      ['tokyu', 50000],
      ['ta', 19694],
      ['spot', 4000],
    ]);
    // 源泉徴収ありの TA で額面が未入力の 6 月分
    expect(y.missingGross).toBe(1);
  });
});

describe('古いバックアップ', () => {
  it('年収の壁が無いバックアップも読める', () => {
    const old = { app: 'balance-of-payment', version: 1, accounts: [], transactions: [], categories: [], tags: [], incomeSources: [], recurrings: [], quickButtons: [] };
    expect(parseBackupJson(JSON.stringify(old)).incomeWalls).toEqual([]);
  });
});

describe('記録開始前の収入', () => {
  it('残高と月の収支には入れず、年間の所得にだけ数える', () => {
    const past = tx({ date: '2026-06-25', kind: 'income', amount: 9694, accountId: '', incomeSourceId: 'ta', gross: 10000, withholding: 306, beforeStart: true });
    const now = tx({ date: '2026-11-25', kind: 'income', amount: 50000, accountId: 'bank', incomeSourceId: 'tokyu' });
    const txs = [past, now];
    expect(accountBalance(bank, txs)).toBe(150000);
    expect(monthSummary(txs, sources, '2026-06').income).toBe(0);
    expect(monthSummary(txs, sources, '2026-11').income).toBe(50000);
    const y = taxableYear(txs, sources, 2026);
    expect([y.salary, y.withholding, y.months[5].salary]).toEqual([60000, 306, 10000]);
    expect(annualIncome(txs, sources, 2026).byType.get('salary')?.gross).toBe(60000);
    expect(toCsv({ ...({ accounts: [], categories: [], tags: [], incomeSources: sources, recurrings: [], quickButtons: [], incomeWalls: [] } as unknown as AppData), transactions: [past] }).split('\r\n')[1]).toContain(',開始前,');
  });
});

describe('金額が毎回変わる定期予定', () => {
  it('最後に確定した回の金額を返す', () => {
    const txs = [
      tx({ date: '2026-10-05', kind: 'expense', amount: 3300, accountId: 'card', recurringId: 'claude', recurringDate: '2026-10-05' }),
      tx({ date: '2026-11-05', kind: 'expense', amount: 3412, accountId: 'card', recurringId: 'claude', recurringDate: '2026-11-05' }),
      tx({ date: '2026-09-05', kind: 'expense', amount: 3150, accountId: 'card', recurringId: 'claude', recurringDate: '2026-09-05' }),
      tx({ date: '2026-12-01', kind: 'expense', amount: 980, accountId: 'card', recurringId: 'other' }),
    ];
    expect(lastRecurringAmount(txs, 'claude')).toBe(3412);
    expect(lastRecurringAmount(txs, 'none')).toBeUndefined();
  });
});
