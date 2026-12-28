import { useSyncExternalStore } from 'react';
import {
  arrayRemove,
  arrayUnion,
  collection,
  deleteDoc,
  deleteField,
  doc,
  getDoc,
  getDocs,
  getDocsFromServer,
  onSnapshot,
  setDoc,
  updateDoc,
  writeBatch,
  type DocumentData,
  type Unsubscribe,
} from 'firebase/firestore';
import { toast } from '../components/ui';
import { stripSyncMeta } from '../domain/migration';
import {
  EMPTY_USER_PREFS,
  type IngestMeta,
  type PendingStatement,
  type PendingStatementStatus,
  type UserPrefs,
} from '../domain/pendingStatement';
import type { Account, AppData, Category, IncomeSource, IncomeWall, QuickButton, Recurring, Tag, Tx } from '../domain/types';
import { getLoadedFirebaseClient, handleFirestoreError, OperationType } from './firebase';
import { seedData } from './seed';

export type TableName = keyof AppData;

const TABLE_NAMES: TableName[] = [
  'accounts',
  'transactions',
  'categories',
  'tags',
  'incomeSources',
  'recurrings',
  'quickButtons',
  'incomeWalls',
];

const BATCH_LIMIT = 400;
const WRITE_WAIT_MS = 2500;
const DEVICE_ID_KEY = 'shushiDeviceId';

function resolveDeviceId(): string {
  try {
    const existing = localStorage.getItem(DEVICE_ID_KEY);
    if (existing) return existing;
    const next = crypto.randomUUID();
    localStorage.setItem(DEVICE_ID_KEY, next);
    return next;
  } catch {
    return crypto.randomUUID();
  }
}

export const DEVICE_ID = resolveDeviceId();

export const newId = () => crypto.randomUUID();

const byOrder = <T extends { order: number }>(list: T[]) => [...list].sort((a, b) => a.order - b.order);

export interface SyncStatus {
  online: boolean;
  pendingWrites: number;
  fromCache: boolean;
  lastSyncedAt?: number;
  error?: string;
}

export interface DocMeta {
  updatedAt?: number;
  updatedBy?: string;
}

// ---------- 内部ストア（React useSyncExternalStore 連携） ----------

let activeUid: string | null = null;
let currentData: AppData | undefined;
let syncStatus: SyncStatus = {
  online: typeof navigator === 'undefined' ? true : navigator.onLine,
  pendingWrites: 0,
  fromCache: false,
};

const tableCache = new Map<TableName, unknown[]>();
const tableReady = new Set<TableName>();
const tablePending = new Map<TableName, number>();
const tableFromCache = new Map<TableName, boolean>();
const docMetaMap = new Map<string, DocMeta>();

const dataListeners = new Set<() => void>();
const syncListeners = new Set<() => void>();
const pendingListeners = new Set<() => void>();
const ingestMetaListeners = new Set<() => void>();
const userPrefsListeners = new Set<() => void>();

let pendingStatementsCache: PendingStatement[] = [];
let ingestMetaCache: IngestMeta | undefined;
let userPrefsCache: UserPrefs = EMPTY_USER_PREFS;

function emitPendingStatements() {
  pendingListeners.forEach((l) => l());
}

function emitIngestMeta() {
  ingestMetaListeners.forEach((l) => l());
}

function emitUserPrefs() {
  userPrefsListeners.forEach((l) => l());
}

function emitData() {
  if (tableReady.size < TABLE_NAMES.length) {
    currentData = undefined;
  } else {
    currentData = {
      accounts: byOrder((tableCache.get('accounts') ?? []) as Account[]),
      transactions: (tableCache.get('transactions') ?? []) as Tx[],
      categories: byOrder((tableCache.get('categories') ?? []) as Category[]),
      tags: byOrder((tableCache.get('tags') ?? []) as Tag[]),
      incomeSources: byOrder((tableCache.get('incomeSources') ?? []) as IncomeSource[]),
      recurrings: byOrder((tableCache.get('recurrings') ?? []) as Recurring[]),
      quickButtons: byOrder((tableCache.get('quickButtons') ?? []) as QuickButton[]),
      incomeWalls: byOrder((tableCache.get('incomeWalls') ?? []) as IncomeWall[]),
    };
  }
  dataListeners.forEach((l) => l());
}

function emitSync(patch?: Partial<SyncStatus>) {
  let pendingWrites = 0;
  for (const n of tablePending.values()) pendingWrites += n;
  let fromCache = false;
  for (const v of tableFromCache.values()) if (v) fromCache = true;
  const online = typeof navigator === 'undefined' ? true : navigator.onLine;
  const syncedNow = online && !fromCache && pendingWrites === 0 && tableReady.size === TABLE_NAMES.length;
  syncStatus = {
    ...syncStatus,
    online,
    pendingWrites,
    fromCache,
    ...(syncedNow ? { lastSyncedAt: Date.now() } : {}),
    ...patch,
  };
  syncListeners.forEach((l) => l());
}

function metaKey(table: TableName, id: string) {
  return `${table}:${id}`;
}

export function getDocMeta(table: TableName, id: string): DocMeta | undefined {
  return docMetaMap.get(metaKey(table, id));
}

export function useAppData(): AppData | undefined {
  return useSyncExternalStore(
    (l) => {
      dataListeners.add(l);
      return () => {
        dataListeners.delete(l);
      };
    },
    () => currentData,
  );
}

export function useSyncStatus(): SyncStatus {
  return useSyncExternalStore(
    (l) => {
      syncListeners.add(l);
      return () => {
        syncListeners.delete(l);
      };
    },
    () => syncStatus,
  );
}

export function usePendingStatements(): PendingStatement[] {
  return useSyncExternalStore(
    (l) => {
      pendingListeners.add(l);
      return () => {
        pendingListeners.delete(l);
      };
    },
    () => pendingStatementsCache,
  );
}

export function useIngestMeta(): IngestMeta | undefined {
  return useSyncExternalStore(
    (l) => {
      ingestMetaListeners.add(l);
      return () => {
        ingestMetaListeners.delete(l);
      };
    },
    () => ingestMetaCache,
  );
}

export function useUserPrefs(): UserPrefs {
  return useSyncExternalStore(
    (l) => {
      userPrefsListeners.add(l);
      return () => {
        userPrefsListeners.delete(l);
      };
    },
    () => userPrefsCache,
  );
}

// ---------- Firestore パス・変換ユーティリティ ----------

function requireUid(): string {
  if (!activeUid) throw new Error('ログインが必要です');
  return activeUid;
}

function userCol(uid: string, table: TableName) {
  return collection(getLoadedFirebaseClient().firestore, 'users', uid, table);
}

function userDoc(uid: string, table: TableName, id: string) {
  return doc(getLoadedFirebaseClient().firestore, 'users', uid, table, id);
}

function userMetaDoc(uid: string) {
  return doc(getLoadedFirebaseClient().firestore, 'users', uid, 'meta', 'state');
}

/** undefined を再帰的に除外する（Firestore は undefined 値を保存できないため）。 */
function stripUndefinedDeep(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(stripUndefinedDeep).filter((v) => v !== undefined);
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (v !== undefined) out[k] = stripUndefinedDeep(v);
    }
    return out;
  }
  return value;
}

function serializeForSet(record: object): DocumentData {
  const clean = stripUndefinedDeep(record) as Record<string, unknown>;
  clean._updatedAt = Date.now();
  clean._updatedBy = DEVICE_ID;
  return clean;
}

function serializeForUpdate(patch: Record<string, unknown>): DocumentData {
  const out: Record<string, unknown> = {
    _updatedAt: Date.now(),
    _updatedBy: DEVICE_ID,
  };
  for (const [k, v] of Object.entries(patch)) {
    out[k] = v === undefined ? deleteField() : stripUndefinedDeep(v);
  }
  return out;
}

/**
 * オフライン時はローカルキャッシュ反映後に即座に制御を返し、
 * オンライン時はサーバー完了を待ちつつ長時間の待ちで画面が固まらないようにする。
 */
async function commitWrite(promise: Promise<unknown>, op: OperationType, path: string): Promise<void> {
  const guarded = promise.catch((err) => {
    const isOffline = typeof navigator !== 'undefined' && !navigator.onLine;
    if (isOffline) {
      toast('同期エラーが発生しました。通信復帰後に確認してください。', 'error');
    }
    handleFirestoreError(err, op, path);
  });

  if (typeof navigator !== 'undefined' && !navigator.onLine) {
    // オフライン時はローカルキャッシュへキュー投入済みなので画面操作を止めない
    void guarded.catch(() => undefined);
    return;
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  const softTimeout = new Promise<'queued'>((resolve) => {
    timer = setTimeout(() => resolve('queued'), WRITE_WAIT_MS);
  });
  try {
    const outcome = await Promise.race([guarded.then(() => 'synced' as const), softTimeout]);
    if (outcome === 'queued') {
      // サーバー応答待ちが長い場合はバックグラウンド同期に切り替え、失敗時のみ通知する
      void guarded.catch(() => {
        toast('クラウドへの同期に失敗しました。権限または通信を確認してください。', 'error');
      });
    }
  } finally {
    clearTimeout(timer);
  }
}

// ---------- 初回シードとリアルタイム同期 ----------

async function ensureSeeded(uid: string): Promise<void> {
  const metaRef = userMetaDoc(uid);
  try {
    const snap = await getDoc(metaRef);
    if (snap.exists() && snap.data()?.initialized) return;
  } catch {
    // オフライン初回などは既存のキャッシュ描画を優先
    return;
  }

  // すでに他テーブルにデータがある場合は上書きせず initialized だけ立てる
  const [accSnap, txSnap, catSnap] = await Promise.all([
    getDocs(userCol(uid, 'accounts')),
    getDocs(userCol(uid, 'transactions')),
    getDocs(userCol(uid, 'categories')),
  ]);
  const { firestore } = getLoadedFirebaseClient();
  const batch = writeBatch(firestore);
  if (accSnap.empty && txSnap.empty && catSnap.empty) {
    const seed = seedData();
    const putAll = <T extends { id: string }>(table: TableName, items: T[]) => {
      for (const item of items) {
        batch.set(userDoc(uid, table, item.id), serializeForSet(item));
      }
    };
    putAll('accounts', seed.accounts);
    putAll('categories', seed.categories);
    putAll('tags', seed.tags);
    putAll('incomeSources', seed.incomeSources);
    putAll('recurrings', seed.recurrings);
    putAll('quickButtons', seed.quickButtons);
    putAll('incomeWalls', seed.incomeWalls);
  }
  batch.set(metaRef, { schemaVersion: 2, initialized: true, updatedAt: Date.now() }, { merge: true });
  await batch.commit();
}

/** 認証およびサーバー認可を通過したユーザーのみ同期を開始する。 */
export function startSync(uid: string): () => void {
  activeUid = uid;
  tableCache.clear();
  tableReady.clear();
  tablePending.clear();
  tableFromCache.clear();
  docMetaMap.clear();
  currentData = undefined;
  pendingStatementsCache = [];
  ingestMetaCache = undefined;
  userPrefsCache = EMPTY_USER_PREFS;
  emitData();
  emitPendingStatements();
  emitIngestMeta();
  emitUserPrefs();
  emitSync({ error: undefined });

  const unsubs: Unsubscribe[] = [];
  const { firestore } = getLoadedFirebaseClient();
  for (const table of TABLE_NAMES) {
    const colRef = userCol(uid, table);
    const path = `users/${uid}/${table}`;
    const unsub = onSnapshot(
      colRef,
      { includeMetadataChanges: true },
      (snap) => {
        const items: unknown[] = [];
        let pending = 0;
        const seenIds = new Set<string>();
        for (const d of snap.docs) {
          const raw = d.data();
          if (d.metadata.hasPendingWrites) pending += 1;
          const id = typeof raw.id === 'string' ? raw.id : d.id;
          seenIds.add(id);
          docMetaMap.set(metaKey(table, id), {
            updatedAt: typeof raw._updatedAt === 'number' ? raw._updatedAt : undefined,
            updatedBy: typeof raw._updatedBy === 'string' ? raw._updatedBy : undefined,
          });
          items.push(stripSyncMeta({ ...raw, id }));
        }
        // 削除されたドキュメントのメタを掃除
        for (const k of [...docMetaMap.keys()]) {
          if (k.startsWith(`${table}:`) && !seenIds.has(k.slice(table.length + 1))) {
            docMetaMap.delete(k);
          }
        }
        tableCache.set(table, items);
        tableReady.add(table);
        tablePending.set(table, pending);
        tableFromCache.set(table, snap.metadata.fromCache);
        emitData();
        emitSync({ error: undefined });
      },
      (err) => {
        emitSync({ error: err.message });
        try {
          handleFirestoreError(err, OperationType.LIST, path);
        } catch {
          // 画面に同期エラー表示を残すため例外は握りつぶして通知
        }
      },
    );
    unsubs.push(unsub);
  }

  // 自動取り込み済みの確認待ち明細（削除せず状態管理で重複を防ぐ）
  unsubs.push(
    onSnapshot(
      collection(firestore, 'users', uid, 'pendingStatements'),
      (snap) => {
        pendingStatementsCache = snap.docs.map((d) => ({ ...(d.data() as PendingStatement), id: d.id }));
        emitPendingStatements();
      },
      (err) => {
        console.warn('pendingStatements listener error:', err.message);
      },
    ),
  );

  // 自動取り込みの最終受信日時・未読取イベント（サーバー書き込み専用）
  unsubs.push(
    onSnapshot(
      doc(firestore, 'users', uid, 'meta', 'ingest'),
      (snap) => {
        ingestMetaCache = snap.exists() ? (snap.data() as IngestMeta) : undefined;
        emitIngestMeta();
      },
      (err) => {
        console.warn('meta/ingest listener error:', err.message);
      },
    ),
  );

  // 振替判定語と確認済み未読取ハッシュ（アプリ側のユーザー設定）
  unsubs.push(
    onSnapshot(
      doc(firestore, 'users', uid, 'meta', 'prefs'),
      (snap) => {
        if (!snap.exists()) {
          userPrefsCache = EMPTY_USER_PREFS;
        } else {
          const raw = snap.data();
          userPrefsCache = {
            transferKeywords: Array.isArray(raw.transferKeywords)
              ? raw.transferKeywords.filter((x): x is string => typeof x === 'string')
              : [],
            dismissedUnparsedHashes: Array.isArray(raw.dismissedUnparsedHashes)
              ? raw.dismissedUnparsedHashes.filter((x): x is string => typeof x === 'string')
              : [],
            updatedAt: typeof raw.updatedAt === 'number' ? raw.updatedAt : undefined,
          };
        }
        emitUserPrefs();
      },
      (err) => {
        console.warn('meta/prefs listener error:', err.message);
      },
    ),
  );

  const onNetworkChange = () => emitSync();
  window.addEventListener('online', onNetworkChange);
  window.addEventListener('offline', onNetworkChange);

  void ensureSeeded(uid).catch((err) => {
    console.error('Failed to ensure initial seed:', err);
  });

  return () => {
    unsubs.forEach((u) => u());
    window.removeEventListener('online', onNetworkChange);
    window.removeEventListener('offline', onNetworkChange);
    if (activeUid === uid) {
      activeUid = null;
      tableCache.clear();
      tableReady.clear();
      tablePending.clear();
      tableFromCache.clear();
      docMetaMap.clear();
      currentData = undefined;
      pendingStatementsCache = [];
      ingestMetaCache = undefined;
      userPrefsCache = EMPTY_USER_PREFS;
      emitData();
      emitPendingStatements();
      emitIngestMeta();
      emitUserPrefs();
    }
  };
}

// ---------- テーブル互換 API ----------

function createTableApi<T extends { id: string }>(table: TableName) {
  return {
    async toArray(): Promise<T[]> {
      if (tableReady.has(table)) return [...((tableCache.get(table) ?? []) as T[])];
      const uid = requireUid();
      const path = `users/${uid}/${table}`;
      try {
        const snap = await getDocs(userCol(uid, table));
        return snap.docs.map((d) => stripSyncMeta({ ...d.data(), id: d.id }) as unknown as T);
      } catch (err) {
        handleFirestoreError(err, OperationType.LIST, path);
      }
    },
    async put(item: T): Promise<void> {
      const uid = requireUid();
      const path = `users/${uid}/${table}/${item.id}`;
      await commitWrite(setDoc(userDoc(uid, table, item.id), serializeForSet(item)), OperationType.WRITE, path);
    },
    async update(id: string, patch: Partial<T>): Promise<void> {
      const uid = requireUid();
      const path = `users/${uid}/${table}/${id}`;
      await commitWrite(
        updateDoc(userDoc(uid, table, id), serializeForUpdate(patch as Record<string, unknown>)),
        OperationType.UPDATE,
        path,
      );
    },
    async delete(id: string): Promise<void> {
      const uid = requireUid();
      const path = `users/${uid}/${table}/${id}`;
      await commitWrite(deleteDoc(userDoc(uid, table, id)), OperationType.DELETE, path);
    },
  };
}

export const db = {
  accounts: createTableApi<Account>('accounts'),
  transactions: createTableApi<Tx>('transactions'),
  categories: createTableApi<Category>('categories'),
  tags: createTableApi<Tag>('tags'),
  incomeSources: createTableApi<IncomeSource>('incomeSources'),
  recurrings: createTableApi<Recurring>('recurrings'),
  quickButtons: createTableApi<QuickButton>('quickButtons'),
  incomeWalls: createTableApi<IncomeWall>('incomeWalls'),
};

export async function loadAll(): Promise<AppData> {
  if (currentData) return currentData;
  const uid = requireUid();
  const entries = await Promise.all(
    TABLE_NAMES.map(async (table) => {
      const snap = await getDocs(userCol(uid, table));
      return [table, snap.docs.map((d) => stripSyncMeta({ ...d.data(), id: d.id }))] as const;
    }),
  );
  const map = Object.fromEntries(entries);
  return {
    accounts: byOrder(map.accounts as Account[]),
    transactions: map.transactions as Tx[],
    categories: byOrder(map.categories as Category[]),
    tags: byOrder(map.tags as Tag[]),
    incomeSources: byOrder(map.incomeSources as IncomeSource[]),
    recurrings: byOrder(map.recurrings as Recurring[]),
    quickButtons: byOrder(map.quickButtons as QuickButton[]),
    incomeWalls: byOrder(map.incomeWalls as IncomeWall[]),
  };
}

/** サーバーから強制的に全件を取得する（バックアップ移行直後の照合用）。 */
export async function loadAllFromServer(): Promise<AppData> {
  const uid = requireUid();
  const entries = await Promise.all(
    TABLE_NAMES.map(async (table) => {
      const path = `users/${uid}/${table}`;
      try {
        const snap = await getDocsFromServer(userCol(uid, table));
        return [table, snap.docs.map((d) => stripSyncMeta({ ...d.data(), id: d.id }))] as const;
      } catch (err) {
        handleFirestoreError(err, OperationType.LIST, path);
      }
    }),
  );
  const map = Object.fromEntries(entries);
  return {
    accounts: byOrder(map.accounts as Account[]),
    transactions: map.transactions as Tx[],
    categories: byOrder(map.categories as Category[]),
    tags: byOrder(map.tags as Tag[]),
    incomeSources: byOrder(map.incomeSources as IncomeSource[]),
    recurrings: byOrder(map.recurrings as Recurring[]),
    quickButtons: byOrder(map.quickButtons as QuickButton[]),
    incomeWalls: byOrder(map.incomeWalls as IncomeWall[]),
  };
}

export type OrderedTable = Exclude<TableName, 'transactions'>;

/** 並び順をバッチで一括更新する。 */
export async function reorderTable(table: OrderedTable, ids: string[]): Promise<void> {
  const uid = requireUid();
  const { firestore } = getLoadedFirebaseClient();
  const batch = writeBatch(firestore);
  const now = Date.now();
  for (const [order, id] of ids.entries()) {
    batch.update(userDoc(uid, table, id), { order, _updatedAt: now, _updatedBy: DEVICE_ID });
  }
  await commitWrite(batch.commit(), OperationType.UPDATE, `users/${uid}/${table}`);
}

/** 2台同時操作でも追記が消えないよう arrayUnion でスキップ日を追加する。 */
export async function addAccountSkipped(accountId: string, recurringDate: string): Promise<void> {
  const uid = requireUid();
  const path = `users/${uid}/accounts/${accountId}`;
  await commitWrite(
    updateDoc(userDoc(uid, 'accounts', accountId), {
      skipped: arrayUnion(recurringDate),
      _updatedAt: Date.now(),
      _updatedBy: DEVICE_ID,
    }),
    OperationType.UPDATE,
    path,
  );
}

export async function removeAccountSkipped(accountId: string, recurringDate: string): Promise<void> {
  const uid = requireUid();
  const path = `users/${uid}/accounts/${accountId}`;
  await commitWrite(
    updateDoc(userDoc(uid, 'accounts', accountId), {
      skipped: arrayRemove(recurringDate),
      _updatedAt: Date.now(),
      _updatedBy: DEVICE_ID,
    }),
    OperationType.UPDATE,
    path,
  );
}

export async function addRecurringSkipped(recurringId: string, recurringDate: string): Promise<void> {
  const uid = requireUid();
  const path = `users/${uid}/recurrings/${recurringId}`;
  await commitWrite(
    updateDoc(userDoc(uid, 'recurrings', recurringId), {
      skipped: arrayUnion(recurringDate),
      _updatedAt: Date.now(),
      _updatedBy: DEVICE_ID,
    }),
    OperationType.UPDATE,
    path,
  );
}

export async function removeRecurringSkipped(recurringId: string, recurringDate: string): Promise<void> {
  const uid = requireUid();
  const path = `users/${uid}/recurrings/${recurringId}`;
  await commitWrite(
    updateDoc(userDoc(uid, 'recurrings', recurringId), {
      skipped: arrayRemove(recurringDate),
      _updatedAt: Date.now(),
      _updatedBy: DEVICE_ID,
    }),
    OperationType.UPDATE,
    path,
  );
}

export async function addStatementIgnored(accountId: string, key: string): Promise<void> {
  const uid = requireUid();
  const path = `users/${uid}/accounts/${accountId}`;
  await commitWrite(
    updateDoc(userDoc(uid, 'accounts', accountId), {
      statementIgnored: arrayUnion(key),
      _updatedAt: Date.now(),
      _updatedBy: DEVICE_ID,
    }),
    OperationType.UPDATE,
    path,
  );
}

export async function removeStatementIgnored(accountId: string, key: string): Promise<void> {
  const uid = requireUid();
  const path = `users/${uid}/accounts/${accountId}`;
  await commitWrite(
    updateDoc(userDoc(uid, 'accounts', accountId), {
      statementIgnored: arrayRemove(key),
      _updatedAt: Date.now(),
      _updatedBy: DEVICE_ID,
    }),
    OperationType.UPDATE,
    path,
  );
}

/**
 * 記録を保存する。立替精算の収入なら、選んだ立替支出に精算済みの紐付けを付け直す。
 * settledIds を渡さなければ紐付けは変更しない。
 */
export async function saveTx(tx: Tx, settledIds?: string[]): Promise<void> {
  const uid = requireUid();
  const { firestore } = getLoadedFirebaseClient();
  const batch = writeBatch(firestore);
  const now = Date.now();
  const txs = (tableCache.get('transactions') ?? []) as Tx[];

  batch.set(userDoc(uid, 'transactions', tx.id), serializeForSet(tx));

  // 返金は元の支出のカテゴリ・タグで差し引くので、元を変えたら合わせる
  if (tx.kind === 'expense' && !tx.refundOf) {
    for (const r of txs) {
      if (r.refundOf === tx.id) {
        batch.update(userDoc(uid, 'transactions', r.id), {
          categoryId: tx.categoryId ?? deleteField(),
          tagId: tx.tagId ?? deleteField(),
          _updatedAt: now,
          _updatedBy: DEVICE_ID,
        });
      }
    }
  }

  if (settledIds) {
    for (const t of txs) {
      if (t.settledByTxId === tx.id && !settledIds.includes(t.id)) {
        batch.update(userDoc(uid, 'transactions', t.id), {
          settledByTxId: deleteField(),
          _updatedAt: now,
          _updatedBy: DEVICE_ID,
        });
      }
    }
    for (const id of settledIds) {
      batch.update(userDoc(uid, 'transactions', id), {
        settledByTxId: tx.id,
        _updatedAt: now,
        _updatedBy: DEVICE_ID,
      });
    }
  }

  await commitWrite(batch.commit(), OperationType.WRITE, `users/${uid}/transactions/${tx.id}`);
}

/** 記録を削除する。精算の紐付けがあれば未精算に戻す。支出に紐付いた返金も一緒に削除する。 */
export async function deleteTx(id: string): Promise<void> {
  const uid = requireUid();
  const { firestore } = getLoadedFirebaseClient();
  const batch = writeBatch(firestore);
  const now = Date.now();
  const txs = (tableCache.get('transactions') ?? []) as Tx[];

  for (const t of txs) {
    if (t.refundOf === id) {
      batch.delete(userDoc(uid, 'transactions', t.id));
    } else if (t.settledByTxId === id) {
      batch.update(userDoc(uid, 'transactions', t.id), {
        settledByTxId: deleteField(),
        _updatedAt: now,
        _updatedBy: DEVICE_ID,
      });
    }
  }
  batch.delete(userDoc(uid, 'transactions', id));
  await commitWrite(batch.commit(), OperationType.DELETE, `users/${uid}/transactions/${id}`);
}

/** 削除直後の「元に戻す」用。元の記録・連鎖削除された返金・立替精算の紐付けを一括復元する。 */
export async function restoreDeletedTx(tx: Tx, refunds: Tx[], settledIds: string[]): Promise<void> {
  const uid = requireUid();
  const { firestore } = getLoadedFirebaseClient();
  const batch = writeBatch(firestore);
  const now = Date.now();
  batch.set(userDoc(uid, 'transactions', tx.id), serializeForSet(tx));
  for (const r of refunds) {
    batch.set(userDoc(uid, 'transactions', r.id), serializeForSet(r));
  }
  for (const id of settledIds) {
    batch.update(userDoc(uid, 'transactions', id), {
      settledByTxId: tx.id,
      _updatedAt: now,
      _updatedBy: DEVICE_ID,
    });
  }
  await commitWrite(batch.commit(), OperationType.WRITE, `users/${uid}/transactions/${tx.id}`);
}

/** 全データを置き換える（バックアップ移行・復元用）。500件上限を超えないよう分割実行する。 */
export async function replaceAll(
  data: AppData,
  onProgress?: (done: number, total: number) => void,
): Promise<void> {
  const uid = requireUid();
  if (typeof navigator !== 'undefined' && !navigator.onLine) {
    throw new Error('バックアップの読み込みはオンラインのときに行ってください');
  }
  const { firestore } = getLoadedFirebaseClient();

  type Op =
    | { kind: 'set'; table: TableName; id: string; payload: DocumentData }
    | { kind: 'delete'; table: TableName; id: string };
  const ops: Op[] = [];

  for (const table of TABLE_NAMES) {
    const incoming = data[table] as { id: string }[];
    const incomingIds = new Set(incoming.map((x) => x.id));
    const existingSnap = await getDocsFromServer(userCol(uid, table)).catch(() => getDocs(userCol(uid, table)));
    for (const d of existingSnap.docs) {
      if (!incomingIds.has(d.id)) {
        ops.push({ kind: 'delete', table, id: d.id });
      }
    }
    for (const item of incoming) {
      ops.push({ kind: 'set', table, id: item.id, payload: serializeForSet(item) });
    }
  }

  const total = ops.length + 1;
  let done = 0;
  onProgress?.(0, total);

  for (let i = 0; i < ops.length; i += BATCH_LIMIT) {
    const chunk = ops.slice(i, i + BATCH_LIMIT);
    const batch = writeBatch(firestore);
    for (const op of chunk) {
      const ref = userDoc(uid, op.table, op.id);
      if (op.kind === 'set') batch.set(ref, op.payload);
      else batch.delete(ref);
    }
    try {
      await batch.commit();
    } catch (err) {
      handleFirestoreError(err, OperationType.WRITE, `users/${uid}`);
    }
    done += chunk.length;
    onProgress?.(done, total);
  }

  await setDoc(
    userMetaDoc(uid),
    { schemaVersion: 2, initialized: true, updatedAt: Date.now(), lastImportAt: Date.now() },
    { merge: true },
  );
  onProgress?.(total, total);
}

/** 全データを消して初期状態(プリセットのみ)に戻す。 */
export const resetAll = () => replaceAll({ ...seedData(), transactions: [] });

// ---------- 自動取り込み明細の状態更新・ユーザー設定 ----------

/**
 * 確認待ち明細の状態（pending / confirmed / ignored）だけを更新する。
 * 重複取り込みを防ぐため、確定・無視してもドキュメントは削除しない。
 */
export async function setPendingStatementStatus(
  id: string,
  status: PendingStatementStatus,
  resolvedTxId?: string,
): Promise<void> {
  const uid = requireUid();
  const { firestore } = getLoadedFirebaseClient();
  const path = `users/${uid}/pendingStatements/${id}`;
  const patch: Record<string, unknown> = {
    status,
    updatedAt: Date.now(),
  };
  if (resolvedTxId !== undefined) {
    patch.resolvedTxId = resolvedTxId;
  }
  await commitWrite(updateDoc(doc(firestore, 'users', uid, 'pendingStatements', id), patch), OperationType.UPDATE, path);
}

/**
 * 記録漏れ候補を一括で記録へ登録する。
 * 自動取り込み由来の候補は削除せず、状態だけを confirmed（resolvedTxId 付き）へ更新する。
 * Firestore の1バッチ上限(500操作)を超えないよう分割してコミットする。
 */
export async function saveBulkApprovedTxs(
  entries: { tx: Tx; pendingStatementIds?: string[] }[],
): Promise<void> {
  if (entries.length === 0) return;
  const uid = requireUid();
  const { firestore } = getLoadedFirebaseClient();
  const MAX_OPS_PER_BATCH = 400;
  const now = Date.now();

  let batch = writeBatch(firestore);
  let ops = 0;

  const flush = async () => {
    if (ops === 0) return;
    await commitWrite(batch.commit(), OperationType.WRITE, `users/${uid}/transactions`);
    batch = writeBatch(firestore);
    ops = 0;
  };

  for (const entry of entries) {
    const psIds = entry.pendingStatementIds ?? [];
    const needed = 1 + psIds.length;
    if (ops + needed > MAX_OPS_PER_BATCH) {
      await flush();
    }
    batch.set(userDoc(uid, 'transactions', entry.tx.id), serializeForSet(entry.tx));
    ops += 1;
    for (const psId of psIds) {
      batch.update(doc(firestore, 'users', uid, 'pendingStatements', psId), {
        status: 'confirmed',
        resolvedTxId: entry.tx.id,
        updatedAt: now,
      });
      ops += 1;
    }
  }
  await flush();
}

/** 振替候補とみなす利用先キーワード一覧を保存する。 */
export async function saveTransferKeywords(keywords: string[]): Promise<void> {
  const uid = requireUid();
  const { firestore } = getLoadedFirebaseClient();
  const path = `users/${uid}/meta/prefs`;
  const cleaned = [...new Set(keywords.map((k) => k.trim()).filter(Boolean))].slice(0, 100);
  await commitWrite(
    setDoc(
      doc(firestore, 'users', uid, 'meta', 'prefs'),
      {
        transferKeywords: cleaned,
        dismissedUnparsedHashes: userPrefsCache.dismissedUnparsedHashes,
        updatedAt: Date.now(),
      },
      { merge: true },
    ),
    OperationType.WRITE,
    path,
  );
}

/** 確認して消した未読取メールのハッシュを保存する（再表示を防ぐ）。 */
export async function dismissUnparsedHashes(hashes: string[]): Promise<void> {
  const uid = requireUid();
  const { firestore } = getLoadedFirebaseClient();
  const path = `users/${uid}/meta/prefs`;
  const merged = [...new Set([...userPrefsCache.dismissedUnparsedHashes, ...hashes.filter(Boolean)])].slice(-300);
  await commitWrite(
    setDoc(
      doc(firestore, 'users', uid, 'meta', 'prefs'),
      {
        transferKeywords: userPrefsCache.transferKeywords,
        dismissedUnparsedHashes: merged,
        updatedAt: Date.now(),
      },
      { merge: true },
    ),
    OperationType.WRITE,
    path,
  );
}

