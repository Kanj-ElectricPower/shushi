import { addDays, addMonths, dateInMonth, monthOf } from './dates';
import { shiftToBusinessDay, type BusinessDayShift } from './holidays';
import type { Account, Tx } from './types';

/** この記録が口座残高をいくら動かすか。 */
export function txEffect(tx: Tx, accountId: string): number {
  if (tx.beforeStart) return 0;
  switch (tx.kind) {
    case 'expense':
      // 返金はお金が戻る向き
      return tx.accountId === accountId ? (tx.refundOf ? tx.amount : -tx.amount) : 0;
    case 'income':
    case 'adjustment':
      return tx.accountId === accountId ? tx.amount : 0;
    case 'transfer':
      // ポイントで払った分は移動元から出ていかない(移動先には全額入る)
      return (tx.toAccountId === accountId ? tx.amount : 0) - (tx.accountId === accountId ? tx.amount - (tx.points ?? 0) : 0);
  }
}

/** 口座に入った振替のうち、ポイントで払った分の累計(NISAの積立元本の内訳)。 */
export const pointsInvested = (account: Account, txs: Tx[]) =>
  txs.reduce((sum, tx) => sum + (tx.kind === 'transfer' && tx.toAccountId === account.id ? (tx.points ?? 0) : 0), 0);

/** 口座残高。カードは未払い額がマイナスで返る。 */
export function accountBalance(account: Account, txs: Tx[]): number {
  return txs.reduce((sum, tx) => sum + txEffect(tx, account.id), account.openingBalance);
}

export const cardUnpaid = (card: Account, txs: Tx[]) => -accountBalance(card, txs) || 0;

/** 現金は残高を追わない。 */
export const tracksBalance = (account: Account) => account.type !== 'cash';

/** 通常の預金・電子マネーとして残高の合計に数える口座。国債は元本として別に集計、カードは未払い額、NISAは積立元本として別に扱う。 */
export const isMoney = (account: Account) => account.type === 'bank' || account.type === 'ic' || account.type === 'qr';

/** 日本国債口座(元本を実質残高に含めるが、通常の預金とは区別して表示する)。 */
export const isBond = (account: Account) => account.type === 'bond';

export interface EffectiveBalance {
  /** 銀行口座・交通系IC・QR決済の残高の合計 */
  money: number;
  /** 国債の元本合計 */
  bond: number;
  /** カードの未払い額の合計 */
  unpaid: number;
  /** 実質残高(money + bond − unpaid) */
  net: number;
}

/**
 * 実質残高: 預金・IC・QRの残高と国債元本の合計から、これから引き落とされるカードの未払い額を引いた額。
 * NISAの積立元本と、残高を追わない現金は含めない。使わなくなった口座・カードはホームの表示と同じく除く。
 */
export function effectiveBalance(accounts: Account[], txs: Tx[]): EffectiveBalance {
  let money = 0;
  let bond = 0;
  let unpaid = 0;
  for (const account of accounts) {
    if (account.archived) continue;
    if (isMoney(account)) money += accountBalance(account, txs);
    else if (isBond(account)) bond += accountBalance(account, txs);
    else if (account.type === 'card') unpaid += cardUnpaid(account, txs);
  }
  return { money, bond, unpaid, net: money + bond - unpaid };
}

/** 有効な NISA 口座の積立元本の合計(使わなくなった口座は除く)。 */
export function nisaPrincipalTotal(accounts: Account[], txs: Tx[]): number {
  let total = 0;
  for (const account of accounts) {
    if (account.archived || account.type !== 'nisa') continue;
    total += accountBalance(account, txs);
  }
  return total;
}

export interface BankProjectedCard {
  card: Account;
  /** このカードの未払い額 */
  unpaid: number;
}

export interface BankProjectedBalance {
  bank: Account;
  /** 現在の銀行口座残高 */
  balance: number;
  /** この銀行口座が引落口座になっているカードと未払い額 */
  cards: BankProjectedCard[];
  /** 紐づくカードの未払い額の合計 */
  unpaid: number;
  /** カード未払い額を差し引いた後の見込み残高(balance − unpaid) */
  projected: number;
}

export interface BankProjectedBalances {
  /** 各銀行口座の見込み残高 */
  banks: BankProjectedBalance[];
  /** 引落口座が未設定、または有効な銀行口座に紐づいていないカード */
  unassignedCards: BankProjectedCard[];
}

/**
 * 各銀行口座について、引落口座として紐づくクレジットカードの全未払い額を差し引いた見込み残高を計算する。
 * 使わなくなった口座・カードはホームの表示と同じく除く。
 */
export function bankProjectedBalances(accounts: Account[], txs: Tx[]): BankProjectedBalances {
  const active = accounts.filter((a) => !a.archived);
  const banks = active.filter((a) => a.type === 'bank');
  const cardsByBank = new Map<string, BankProjectedCard[]>(banks.map((b) => [b.id, []]));
  const unassignedCards: BankProjectedCard[] = [];

  for (const account of active) {
    if (account.type !== 'card') continue;
    const entry: BankProjectedCard = { card: account, unpaid: cardUnpaid(account, txs) };
    const list = account.paymentAccountId ? cardsByBank.get(account.paymentAccountId) : undefined;
    if (list) list.push(entry);
    else unassignedCards.push(entry);
  }

  return {
    banks: banks.map((bank) => {
      const balance = accountBalance(bank, txs);
      const cards = cardsByBank.get(bank.id) ?? [];
      const unpaid = cards.reduce((sum, c) => sum + c.unpaid, 0);
      return { bank, balance, cards, unpaid, projected: balance - unpaid };
    }),
    unassignedCards,
  };
}

export interface CardStatement {
  cardId: string;
  /** 締め日 */
  closingDate: string;
  /** 約定の引落日(例: 翌月4日)。引落の記録との対応づけに使う */
  dueDate: string;
  /** 実際の引落日(土日祝・年末年始なら営業日にずらした日) */
  paymentDate: string;
  /** 対象期間の利用額 */
  amount: number;
  /** 引落(振替)を記録済みか */
  paid: boolean;
  /** スキップ済みか */
  skipped: boolean;
}

export const cardRecurringId = (cardId: string) => `card:${cardId}`;

/** 手入力した引落(銀行→カードの振替)を、引落日の前後何日までその回の引落とみなすか */
const MANUAL_PAYMENT_WINDOW = 5;

/**
 * カードの締め期間ごとの利用額。締め日・引落日が未設定なら空。
 * 利用のあった最初の月から、upto を含む締め期間までを返す。
 */
export function cardStatements(card: Account, txs: Tx[], upto: string): CardStatement[] {
  if (card.type !== 'card' || !card.closingDay || !card.paymentDay) return [];
  const closingDay = card.closingDay;
  const offset = card.paymentMonthOffset ?? 1;
  // 引落(銀行→カード)以外でカード残高を動かした記録が利用分
  const charges = txs.filter(
    (tx) => tx.kind !== 'adjustment' && !(tx.kind === 'transfer' && tx.toAccountId === card.id) && txEffect(tx, card.id) !== 0,
  );
  // 「未確定の予定」からではなく「＋」で手入力した引落。予定と二重に記録しないよう、日付の近い回を引落済みとして扱う
  const manualPayments = txs.filter((tx) => tx.kind === 'transfer' && tx.toAccountId === card.id && !tx.recurringId);
  const openingDue = card.openingDue?.filter((d) => d.amount !== 0) ?? [];
  if (charges.length === 0 && openingDue.length === 0) return [];
  const closingOf = (month: string) => {
    const [y, m] = month.split('-').map(Number);
    return dateInMonth(y, m, closingDay);
  };
  // 利用のあった最初の月と、開始時点の未払い分が属する締め月のうち早いほうから数える
  const startMonths = [
    ...charges.map((tx) => monthOf(tx.date)),
    ...openingDue.map((d) => addMonths(monthOf(d.dueDate), -offset)),
  ].sort();
  const result: CardStatement[] = [];
  let month = startMonths[0];
  let prevClosing = closingOf(addMonths(month, -1));
  for (;;) {
    const closingDate = closingOf(month);
    const [y, m] = month.split('-').map(Number);
    const dueDate = dateInMonth(y, m + offset, card.paymentDay);
    const paymentDate = shiftToBusinessDay(dueDate, card.paymentShift ?? 'next');
    // 以前の版で約定日のまま記録した引落も、同じ回として扱う
    const keys = [dueDate, paymentDate];
    const amount = charges
      .filter((tx) => tx.date > prevClosing && tx.date <= closingDate)
      .reduce((sum, tx) => sum - txEffect(tx, card.id), 0) + openingDue.filter((d) => d.dueDate === dueDate).reduce((sum, d) => sum + d.amount, 0);
    const windowFrom = addDays(dueDate < paymentDate ? dueDate : paymentDate, -MANUAL_PAYMENT_WINDOW);
    const windowTo = addDays(dueDate > paymentDate ? dueDate : paymentDate, MANUAL_PAYMENT_WINDOW);
    const paid =
      txs.some((tx) => tx.recurringId === cardRecurringId(card.id) && keys.includes(tx.recurringDate ?? '')) ||
      manualPayments.some((tx) => tx.date >= windowFrom && tx.date <= windowTo);
    const skipped = keys.some((k) => card.skipped?.includes(k));
    result.push({ cardId: card.id, closingDate, dueDate, paymentDate, amount, paid, skipped });
    if (closingDate >= upto) break;
    prevClosing = closingDate;
    month = addMonths(month, 1);
  }
  return result;
}

/** 今日以降で最初に来る、未記録の引落予定。 */
export function nextCardPayment(card: Account, txs: Tx[], todayDate: string): CardStatement | undefined {
  return cardStatements(card, txs, todayDate).find(
    (s) => s.paymentDate >= todayDate && !s.paid && s.amount > 0 && !s.skipped,
  );
}

export interface CardSchedule {
  closingDay: number;
  paymentDay: number;
  paymentMonthOffset?: number;
  paymentShift?: BusinessDayShift;
}

/**
 * その日の利用分が引き落とされる回(cardStatements と同じ締め・引落の数え方)。
 * カードでないか、締め日・引落日が未設定なら undefined。
 */
export function cardPaymentFor(card: Account, useDate: string): { closingDate: string; dueDate: string; paymentDate: string } | undefined {
  if (card.type !== 'card' || !card.closingDay || !card.paymentDay) return undefined;
  const offset = card.paymentMonthOffset ?? 1;
  const [y, m] = monthOf(useDate).split('-').map(Number);
  // 締め日を過ぎた利用は翌月の締めに入る
  const closingMonth = useDate <= dateInMonth(y, m, card.closingDay) ? m : m + 1;
  const closingDate = dateInMonth(y, closingMonth, card.closingDay);
  const dueDate = dateInMonth(y, closingMonth + offset, card.paymentDay);
  return { closingDate, dueDate, paymentDate: shiftToBusinessDay(dueDate, card.paymentShift ?? 'next') };
}

export interface UpcomingDue {
  /** 利用期間の初日と締め日 */
  periodStart: string;
  closingDate: string;
  /** 約定の引落日 */
  dueDate: string;
  /** 実際の引落日 */
  paymentDate: string;
}

/**
 * todayDate の時点でまだ引き落とされていない回(締め済みで引落前の回と、利用期間中の回)。
 * 記録開始時点の未払い額を、引落日ごとに入力してもらうために使う。
 */
export function upcomingDues(schedule: CardSchedule, todayDate: string): UpcomingDue[] {
  const offset = schedule.paymentMonthOffset ?? 1;
  const closingOf = (month: string) => {
    const [y, m] = month.split('-').map(Number);
    return dateInMonth(y, m, schedule.closingDay);
  };
  const result: UpcomingDue[] = [];
  const thisMonth = monthOf(todayDate);
  for (let month = addMonths(thisMonth, -(offset + 1)); month <= addMonths(thisMonth, 1); month = addMonths(month, 1)) {
    const closingDate = closingOf(month);
    const periodStart = addDays(closingOf(addMonths(month, -1)), 1);
    const [y, m] = month.split('-').map(Number);
    const dueDate = dateInMonth(y, m + offset, schedule.paymentDay);
    const paymentDate = shiftToBusinessDay(dueDate, schedule.paymentShift ?? 'next');
    if (paymentDate >= todayDate && periodStart <= todayDate) result.push({ periodStart, closingDate, dueDate, paymentDate });
  }
  return result;
}
