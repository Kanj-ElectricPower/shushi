import { daysBetween } from './dates';
import { counterpartAccount, guessCategory, type RowResult } from './statement';
import type { Account, Category, Tx } from './types';

/*
 * 記録漏れ候補の一括登録承認ロジック。
 *
 * - 誤登録を防ぐため、カテゴリや移動先が自動で確定しており、かつ要注意フラグ
 *   （似た記録あり・速報のみ・確報未着・定期予定一致）がない候補だけを対象にする。
 * - カード側の「振替」と交通系IC側の「チャージ」が同時に選ばれた場合は1件の振替にまとめ、
 *   二重登録を防ぐ。
 */

export interface BulkApprovalItem {
  row: RowResult;
  /** 確認画面・行プレビューに表示する登録内容（例: 「食費」「交通費」「振替: カード → Suica」） */
  summaryLabel: string;
  draft: Omit<Tx, 'id' | 'createdAt'>;
  pendingStatementId?: string;
}

export interface BulkCommitEntry {
  tx: Tx;
  pendingStatementIds: string[];
}

export interface BulkApprovalContext {
  accounts: Account[];
  categories: Category[];
  txs: Tx[];
}

/**
 * 記録漏れ候補1件が一括登録の対象になるか判定し、対象なら登録予定の内容を返す。
 * 対象外（要注意・必須項目未確定・返金・入金など）は undefined を返す。
 */
export function evaluateBulkApproval(
  r: RowResult,
  allRows: RowResult[],
  ctx: BulkApprovalContext,
): BulkApprovalItem | undefined {
  if (r.status !== 'missing') return undefined;

  // 要注意候補はすべて一括対象外
  if (r.similar.length > 0) return undefined;
  if (r.row.stage === 'preliminary' || r.row.stalePreliminary) return undefined;
  if (r.pending) return undefined;

  if (!r.row.date || !Number.isInteger(r.row.amount) || r.row.amount <= 0) return undefined;

  const account = ctx.accounts.find((a) => a.id === r.accountId && !a.archived);
  if (!account || account.type === 'nisa' || account.type === 'bond') return undefined;

  const memo = r.row.description.trim() || undefined;
  const pendingStatementId = r.row.pendingStatementId;

  if (r.row.type === 'use') {
    const guessed = guessCategory(r.row, account, ctx.txs, ctx.categories);
    if (!guessed.categoryId) return undefined;
    const category = ctx.categories.find((c) => c.id === guessed.categoryId);
    if (!category) return undefined;

    return {
      row: r,
      summaryLabel: category.name,
      draft: {
        date: r.row.date,
        kind: 'expense',
        amount: r.row.amount,
        accountId: account.id,
        categoryId: category.id,
        ...(guessed.tagId ? { tagId: guessed.tagId } : {}),
        ...(memo ? { memo } : {}),
      },
      pendingStatementId,
    };
  }

  if (r.row.type === 'transfer') {
    const toId = counterpartAccount(r, allRows, ctx.accounts);
    const toAcc = ctx.accounts.find(
      (a) => a.id === toId && !a.archived && a.id !== account.id && a.type !== 'nisa' && a.type !== 'bond',
    );
    if (!toAcc) return undefined;

    return {
      row: r,
      summaryLabel: `振替: ${account.name} → ${toAcc.name}`,
      draft: {
        date: r.row.date,
        kind: 'transfer',
        amount: r.row.amount,
        accountId: account.id,
        toAccountId: toAcc.id,
        ...(memo ? { memo } : {}),
      },
      pendingStatementId,
    };
  }

  if (r.row.type === 'charge') {
    const fromId = counterpartAccount(r, allRows, ctx.accounts);
    const fromAcc = ctx.accounts.find(
      (a) => a.id === fromId && !a.archived && a.id !== account.id && a.type !== 'nisa' && a.type !== 'bond',
    );
    if (!fromAcc) return undefined;

    return {
      row: r,
      summaryLabel: `振替: ${fromAcc.name} → ${account.name}`,
      draft: {
        date: r.row.date,
        kind: 'transfer',
        amount: r.row.amount,
        accountId: fromAcc.id,
        toAccountId: account.id,
        ...(memo ? { memo } : {}),
      },
      pendingStatementId,
    };
  }

  // 返金（元支出の選択必須）と入金（収入源の選択必須）は個別登録のみ
  return undefined;
}

/**
 * 選択された候補から登録用の Tx と pendingStatements 更新リストを組み立てる。
 * 同じ金額・口座・1日以内の「振替」と「チャージ」のペアが両方選ばれていた場合は1件に統合する。
 */
export function buildBulkCommitEntries(
  selected: BulkApprovalItem[],
  makeId: () => string,
  nowMs = Date.now(),
): { entries: BulkCommitEntry[]; mergedPairs: number } {
  const entries: BulkCommitEntry[] = [];
  const usedAsPair = new Set<number>();
  let mergedPairs = 0;

  for (let i = 0; i < selected.length; i++) {
    if (usedAsPair.has(i)) continue;
    const item = selected[i];
    const pendingStatementIds: string[] = [];
    if (item.pendingStatementId) pendingStatementIds.push(item.pendingStatementId);

    if (item.draft.kind === 'transfer' && (item.row.row.type === 'transfer' || item.row.row.type === 'charge')) {
      const oppositeType = item.row.row.type === 'transfer' ? 'charge' : 'transfer';
      for (let j = i + 1; j < selected.length; j++) {
        if (usedAsPair.has(j)) continue;
        const other = selected[j];
        if (
          other.draft.kind === 'transfer' &&
          other.row.row.type === oppositeType &&
          other.draft.amount === item.draft.amount &&
          other.draft.accountId === item.draft.accountId &&
          other.draft.toAccountId === item.draft.toAccountId &&
          Math.abs(daysBetween(other.draft.date, item.draft.date)) <= 1
        ) {
          usedAsPair.add(j);
          mergedPairs += 1;
          if (other.pendingStatementId && !pendingStatementIds.includes(other.pendingStatementId)) {
            pendingStatementIds.push(other.pendingStatementId);
          }
          break;
        }
      }
    }

    entries.push({
      tx: {
        ...item.draft,
        id: makeId(),
        createdAt: nowMs + entries.length,
      },
      pendingStatementIds,
    });
  }

  return { entries, mergedPairs };
}

/** 確認表示用の内訳テキスト（例: 「食費 5件、交通費 12件」）を作る */
export function summarizeBulkApproval(selected: BulkApprovalItem[]): { label: string; count: number }[] {
  const counts = new Map<string, number>();
  for (const item of selected) {
    counts.set(item.summaryLabel, (counts.get(item.summaryLabel) ?? 0) + 1);
  }
  return [...counts.entries()].map(([label, count]) => ({ label, count })).sort((a, b) => b.count - a.count);
}
