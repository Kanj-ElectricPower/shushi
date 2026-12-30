import { accountBalance, cardUnpaid, effectiveBalance } from './balance';
import type { AppData } from './types';

export interface TableCounts {
  accounts: number;
  transactions: number;
  categories: number;
  tags: number;
  incomeSources: number;
  recurrings: number;
  quickButtons: number;
  incomeWalls: number;
}

export interface TxTotals {
  expenseCount: number;
  expenseAmount: number;
  refundCount: number;
  refundAmount: number;
  reimbursableCount: number;
  reimbursableAmount: number;
  unsettledReimbursableAmount: number;
  incomeCount: number;
  incomeAmount: number;
  incomeGross: number;
  incomeWithholding: number;
  transferCount: number;
  transferAmount: number;
  transferPoints: number;
  adjustmentCount: number;
  adjustmentAmount: number;
}

export interface AccountBalanceCheck {
  id: string;
  name: string;
  type: AppData['accounts'][number]['type'];
  balance: number;
  cardUnpaid: number;
}

export interface DataVerificationSummary {
  counts: TableCounts;
  totals: TxTotals;
  effective: { money: number; bond: number; unpaid: number; net: number };
  accountBalances: AccountBalanceCheck[];
  brokenRefundRefs: number;
  brokenSettledRefs: number;
}

export interface VerificationDiffItem {
  label: string;
  expected: number;
  actual: number;
}

export interface VerificationResult {
  matched: boolean;
  diffs: VerificationDiffItem[];
  expected: DataVerificationSummary;
  actual: DataVerificationSummary;
}

/** 同期用の内部メタフィールドを取り除き、現行バックアップ形式と完全互換のデータにする。 */
export function stripSyncMeta<T extends object>(record: T): T {
  const copy = { ...(record as Record<string, unknown>) };
  delete copy._updatedAt;
  delete copy._updatedBy;
  return copy as T;
}

export function cleanAppDataForBackup(data: AppData): AppData {
  return {
    accounts: data.accounts.map(stripSyncMeta),
    transactions: data.transactions.map(stripSyncMeta),
    categories: data.categories.map(stripSyncMeta),
    tags: data.tags.map(stripSyncMeta),
    incomeSources: data.incomeSources.map(stripSyncMeta),
    recurrings: data.recurrings.map(stripSyncMeta),
    quickButtons: data.quickButtons.map(stripSyncMeta),
    incomeWalls: data.incomeWalls.map(stripSyncMeta),
  };
}

/** 件数・種別ごとの合計金額・口座残高・実質残高・参照整合性を集計する。 */
export function summarizeAppData(data: AppData): DataVerificationSummary {
  const counts: TableCounts = {
    accounts: data.accounts.length,
    transactions: data.transactions.length,
    categories: data.categories.length,
    tags: data.tags.length,
    incomeSources: data.incomeSources.length,
    recurrings: data.recurrings.length,
    quickButtons: data.quickButtons.length,
    incomeWalls: data.incomeWalls.length,
  };

  const totals: TxTotals = {
    expenseCount: 0,
    expenseAmount: 0,
    refundCount: 0,
    refundAmount: 0,
    reimbursableCount: 0,
    reimbursableAmount: 0,
    unsettledReimbursableAmount: 0,
    incomeCount: 0,
    incomeAmount: 0,
    incomeGross: 0,
    incomeWithholding: 0,
    transferCount: 0,
    transferAmount: 0,
    transferPoints: 0,
    adjustmentCount: 0,
    adjustmentAmount: 0,
  };

  const txIds = new Set(data.transactions.map((t) => t.id));
  let brokenRefundRefs = 0;
  let brokenSettledRefs = 0;

  for (const tx of data.transactions) {
    if (tx.refundOf && !txIds.has(tx.refundOf)) brokenRefundRefs += 1;
    if (tx.settledByTxId && !txIds.has(tx.settledByTxId)) brokenSettledRefs += 1;

    if (tx.kind === 'expense') {
      if (tx.refundOf) {
        totals.refundCount += 1;
        totals.refundAmount += tx.amount;
      } else {
        totals.expenseCount += 1;
        totals.expenseAmount += tx.amount;
        if (tx.reimbursable) {
          totals.reimbursableCount += 1;
          totals.reimbursableAmount += tx.amount;
          if (!tx.settledByTxId) totals.unsettledReimbursableAmount += tx.amount;
        }
      }
    } else if (tx.kind === 'income') {
      totals.incomeCount += 1;
      totals.incomeAmount += tx.amount;
      totals.incomeGross += tx.gross ?? 0;
      totals.incomeWithholding += tx.withholding ?? 0;
    } else if (tx.kind === 'transfer') {
      totals.transferCount += 1;
      totals.transferAmount += tx.amount;
      totals.transferPoints += tx.points ?? 0;
    } else if (tx.kind === 'adjustment') {
      totals.adjustmentCount += 1;
      totals.adjustmentAmount += tx.amount;
    }
  }

  const accountBalances: AccountBalanceCheck[] = [...data.accounts]
    .sort((a, b) => a.order - b.order || a.id.localeCompare(b.id))
    .map((account) => ({
      id: account.id,
      name: account.name,
      type: account.type,
      balance: accountBalance(account, data.transactions),
      cardUnpaid: account.type === 'card' ? cardUnpaid(account, data.transactions) : 0,
    }));

  return {
    counts,
    totals,
    effective: effectiveBalance(data.accounts, data.transactions),
    accountBalances,
    brokenRefundRefs,
    brokenSettledRefs,
  };
}

const TABLE_LABELS: Record<keyof TableCounts, string> = {
  accounts: '口座・カード件数',
  transactions: '記録件数',
  categories: 'カテゴリ件数',
  tags: '目的タグ件数',
  incomeSources: '収入源件数',
  recurrings: '定期予定件数',
  quickButtons: 'クイック入力件数',
  incomeWalls: '年収の壁件数',
};

const TOTAL_LABELS: Record<keyof TxTotals, string> = {
  expenseCount: '支出件数',
  expenseAmount: '支出合計',
  refundCount: '返金件数',
  refundAmount: '返金合計',
  reimbursableCount: '立替件数',
  reimbursableAmount: '立替合計',
  unsettledReimbursableAmount: '未精算立替合計',
  incomeCount: '収入件数',
  incomeAmount: '収入（手取り）合計',
  incomeGross: '収入（額面）合計',
  incomeWithholding: '源泉徴収合計',
  transferCount: '振替件数',
  transferAmount: '振替合計',
  transferPoints: '振替うちポイント合計',
  adjustmentCount: '調整件数',
  adjustmentAmount: '調整合計',
};

/** 移行元（バックアップ）と移行先（クラウド再取得）の集計を比較する。 */
export function compareVerificationSummaries(
  expected: DataVerificationSummary,
  actual: DataVerificationSummary,
): VerificationResult {
  const diffs: VerificationDiffItem[] = [];

  for (const key of Object.keys(TABLE_LABELS) as (keyof TableCounts)[]) {
    if (expected.counts[key] !== actual.counts[key]) {
      diffs.push({ label: TABLE_LABELS[key], expected: expected.counts[key], actual: actual.counts[key] });
    }
  }
  for (const key of Object.keys(TOTAL_LABELS) as (keyof TxTotals)[]) {
    if (expected.totals[key] !== actual.totals[key]) {
      diffs.push({ label: TOTAL_LABELS[key], expected: expected.totals[key], actual: actual.totals[key] });
    }
  }
  if (expected.effective.money !== actual.effective.money) {
    diffs.push({ label: '残高の合計', expected: expected.effective.money, actual: actual.effective.money });
  }
  if (expected.effective.bond !== actual.effective.bond) {
    diffs.push({ label: '国債元本の合計', expected: expected.effective.bond, actual: actual.effective.bond });
  }
  if (expected.effective.unpaid !== actual.effective.unpaid) {
    diffs.push({ label: 'カード未払い合計', expected: expected.effective.unpaid, actual: actual.effective.unpaid });
  }
  if (expected.effective.net !== actual.effective.net) {
    diffs.push({ label: '実質残高', expected: expected.effective.net, actual: actual.effective.net });
  }

  const actualByAccount = new Map(actual.accountBalances.map((a) => [a.id, a]));
  for (const exp of expected.accountBalances) {
    const act = actualByAccount.get(exp.id);
    if (!act || act.balance !== exp.balance) {
      diffs.push({ label: `口座「${exp.name}」残高`, expected: exp.balance, actual: act?.balance ?? 0 });
    }
    if (exp.type === 'card' && (!act || act.cardUnpaid !== exp.cardUnpaid)) {
      diffs.push({ label: `カード「${exp.name}」未払い額`, expected: exp.cardUnpaid, actual: act?.cardUnpaid ?? 0 });
    }
  }
  if (expected.brokenRefundRefs !== actual.brokenRefundRefs) {
    diffs.push({ label: '返金参照エラー件数', expected: expected.brokenRefundRefs, actual: actual.brokenRefundRefs });
  }
  if (expected.brokenSettledRefs !== actual.brokenSettledRefs) {
    diffs.push({ label: '立替精算参照エラー件数', expected: expected.brokenSettledRefs, actual: actual.brokenSettledRefs });
  }

  return {
    matched: diffs.length === 0,
    diffs,
    expected,
    actual,
  };
}
