import { cardPaymentFor } from './balance';
import { addDays, addMonths, dateInMonth, monthOf } from './dates';
import { addBusinessDays, shiftToBusinessDay } from './holidays';
import type { Account, InvestRule, Recurring, Tx } from './types';

/** 投信のカード積立の日程の初期値(設定画面で変えられる)。 */
export const DEFAULT_INVEST_RULE: InvestRule = {
  baseDay: 21,
  deadlineBefore: 4,
  pointsBefore: 2,
  chargeBefore: 1,
  orderDay: 1,
  tradeAfter: 2,
  settleAfter: 3,
};

/** 「M月分」の回を記録に持たせるときの形(YYYY-MM-01)。 */
export const investKey = (month: string) => `${month}-01`;

/** 記録の recurringDate から「M月分」(YYYY-MM)を取り出す。 */
export const investMonthOf = (recurringDate: string) => recurringDate.slice(0, 7);

export const formatInvestMonth = (month: string) => `${Number(month.slice(5, 7))}月分`;

export interface InvestSchedule {
  /** 何月分か(YYYY-MM) */
  month: string;
  /** 申込締切(ポイント利用の設定もこの日まで) */
  deadline: string;
  /** ポイント減算日 */
  pointsDate: string;
  /** カード利用日(記録する日) */
  chargeDate: string;
  /** 指定日 */
  orderDate: string;
  /** 約定日(実績があれば実績) */
  tradeDate: string;
  tradeActual: boolean;
  /** 受渡日(実績があれば実績。予定は約定日から数える) */
  settleDate: string;
  settleActual: boolean;
  /** カード代金の引落日(移動元がカードで、締め日・引落日を設定しているとき) */
  paymentDate?: string;
}

/**
 * M月分の日程。actual に実際の約定日・受渡日があればそれを使う(約定日だけ実績なら、受渡日の予定はそこから数える)。
 * card を渡すと、カード利用日の利用分が引き落とされる日も求める。
 */
export function investSchedule(
  rule: InvestRule,
  month: string,
  card?: Account,
  actual?: Pick<Tx, 'tradeDate' | 'settleDate'>,
): InvestSchedule {
  const [py, pm] = addMonths(month, -1).split('-').map(Number);
  const base = dateInMonth(py, pm, rule.baseDay);
  const [y, m] = month.split('-').map(Number);
  const orderDate = shiftToBusinessDay(dateInMonth(y, m, rule.orderDay), 'next');
  const chargeDate = addBusinessDays(base, -rule.chargeBefore);
  const tradeDate = actual?.tradeDate || addBusinessDays(orderDate, rule.tradeAfter);
  return {
    month,
    deadline: addBusinessDays(base, -rule.deadlineBefore),
    pointsDate: addBusinessDays(base, -rule.pointsBefore),
    chargeDate,
    orderDate,
    tradeDate,
    tradeActual: !!actual?.tradeDate,
    settleDate: actual?.settleDate || addBusinessDays(tradeDate, rule.settleAfter),
    settleActual: !!actual?.settleDate,
    paymentDate: card ? cardPaymentFor(card, chargeDate)?.paymentDate : undefined,
  };
}

/** 積立の移動元のカード(カードでなければ undefined)。 */
export const sourceCard = (accountId: string | undefined, accounts: Account[]) => {
  const account = accounts.find((a) => a.id === accountId);
  return account?.type === 'card' ? account : undefined;
};

/** カード利用日が from から upto まで(両端含む)の回の日程。 */
export function schedulesBetween(rule: InvestRule, card: Account | undefined, from: string, upto: string): InvestSchedule[] {
  const result: InvestSchedule[] = [];
  if (from > upto) return result;
  // カード利用日は指定日の前月か前々月にあるので、その分だけ広く数えてから絞る
  for (let month = addMonths(monthOf(from), -1); month <= addMonths(monthOf(upto), 2); month = addMonths(month, 1)) {
    const s = investSchedule(rule, month, card);
    if (s.chargeDate >= from && s.chargeDate <= upto) result.push(s);
  }
  return result;
}

/** カード利用日が from 以降の回を、早い順に count 回分。 */
export const upcomingSchedules = (rule: InvestRule, card: Account | undefined, from: string, count: number) =>
  schedulesBetween(rule, card, from, `${addMonths(monthOf(from), count + 1)}-31`).slice(0, count);

/** 定期予定の M月分の日程。投信のカード積立でなければ undefined。 */
export function recurringSchedule(
  rec: Recurring,
  month: string,
  accounts: Account[],
  actual?: Pick<Tx, 'tradeDate' | 'settleDate'>,
): InvestSchedule | undefined {
  if (rec.freq !== 'invest' || !rec.invest) return undefined;
  return investSchedule(rec.invest, month, sourceCard(rec.template.accountId, accounts), actual);
}

/** 記録した積立の日程(実績の約定日・受渡日を反映)。投信のカード積立の記録でなければ undefined。 */
export function txSchedule(tx: Pick<Tx, 'recurringId' | 'recurringDate' | 'tradeDate' | 'settleDate'>, recurrings: Recurring[], accounts: Account[]) {
  const rec = recurrings.find((r) => r.id === tx.recurringId);
  if (!rec || !tx.recurringDate) return undefined;
  return recurringSchedule(rec, investMonthOf(tx.recurringDate), accounts, tx);
}

/** 定期予定の、カード利用日が from から upto まで(両端含む)の回の日程。投信のカード積立でなければ空。 */
export function investOccurrences(rec: Recurring, accounts: Account[], from: string, upto: string): InvestSchedule[] {
  if (rec.freq !== 'invest' || !rec.invest) return [];
  return schedulesBetween(rec.invest, sourceCard(rec.template.accountId, accounts), from, upto);
}

/** 次に来る回(カード利用日が todayDate より後で、開始日以降の、スキップしていない最初の回)。 */
export function nextInvest(rec: Recurring, accounts: Account[], todayDate: string): InvestSchedule | undefined {
  if (rec.freq !== 'invest' || !rec.invest) return undefined;
  const tomorrow = addDays(todayDate, 1);
  const from = rec.startDate > tomorrow ? rec.startDate : tomorrow;
  return upcomingSchedules(rec.invest, sourceCard(rec.template.accountId, accounts), from, 3).find(
    (s) => !rec.skipped.includes(investKey(s.month)),
  );
}

/**
 * NISA口座に入った積立のうち、まだ約定していない(約定日が todayDate より後の)分。
 * 投信のカード積立の記録だけを数える。
 */
export function awaitingTrade(nisaId: string, recurrings: Recurring[], accounts: Account[], txs: Tx[], todayDate: string) {
  let amount = 0;
  let firstTrade: string | undefined;
  for (const tx of txs) {
    if (tx.kind !== 'transfer' || tx.toAccountId !== nisaId) continue;
    const s = txSchedule(tx, recurrings, accounts);
    if (!s || s.tradeDate <= todayDate) continue;
    amount += tx.amount;
    if (!firstTrade || s.tradeDate < firstTrade) firstTrade = s.tradeDate;
  }
  return { amount, firstTrade };
}
