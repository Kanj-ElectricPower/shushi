import { initializeApp, type FirebaseApp } from 'firebase/app';
import { getAuth, type Auth } from 'firebase/auth';
import {
  getFirestore,
  initializeFirestore,
  persistentLocalCache,
  persistentMultipleTabManager,
  type Firestore,
} from 'firebase/firestore';

export interface FirebasePublicConfig {
  apiKey: string;
  authDomain: string;
  projectId: string;
  appId: string;
  firestoreDatabaseId: string;
}

export enum OperationType {
  CREATE = 'create',
  UPDATE = 'update',
  DELETE = 'delete',
  LIST = 'list',
  GET = 'get',
  WRITE = 'write',
}

export interface FirestoreErrorInfo {
  error: string;
  operationType: OperationType;
  path: string | null;
  authInfo: {
    userId?: string | null;
    email?: string | null;
    emailVerified?: boolean | null;
    isAnonymous?: boolean | null;
    tenantId?: string | null;
    providerInfo?: { providerId?: string | null; email?: string | null }[];
  };
}

export interface FirebaseClient {
  app: FirebaseApp;
  auth: Auth;
  firestore: Firestore;
  config: FirebasePublicConfig;
  persistentCacheEnabled: boolean;
}

const CONFIG_CACHE_KEY = 'shushiPublicConfigCache';

let clientPromise: Promise<FirebaseClient> | null = null;
let cachedClient: FirebaseClient | null = null;

function readCachedConfig(): FirebasePublicConfig | null {
  try {
    const raw = localStorage.getItem(CONFIG_CACHE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<FirebasePublicConfig>;
    if (parsed.apiKey && parsed.projectId && parsed.authDomain && parsed.appId && parsed.firestoreDatabaseId) {
      return parsed as FirebasePublicConfig;
    }
    return null;
  } catch {
    return null;
  }
}

function saveCachedConfig(config: FirebasePublicConfig) {
  try {
    localStorage.setItem(CONFIG_CACHE_KEY, JSON.stringify(config));
  } catch {
    // 端末キャッシュに保存できなくてもオンライン動作には影響しない
  }
}

async function fetchPublicConfig(): Promise<FirebasePublicConfig> {
  try {
    const res = await fetch('/api/config', { cache: 'no-store' });
    if (res.ok) {
      const json = (await res.json()) as { firebase?: FirebasePublicConfig };
      if (json.firebase?.apiKey && json.firebase?.projectId && json.firebase?.firestoreDatabaseId) {
        saveCachedConfig(json.firebase);
        return json.firebase;
      }
    }
  } catch {
    // オフライン時は端末に保存した公開設定へフォールバックする
  }
  const fallback = readCachedConfig();
  if (fallback) return fallback;
  throw new Error('アプリ設定を読み込めませんでした。通信状態を確認して再読み込みしてください。');
}

export function getFirebaseClient(): Promise<FirebaseClient> {
  if (!clientPromise) {
    clientPromise = (async () => {
      const config = await fetchPublicConfig();
      const app = initializeApp({
        apiKey: config.apiKey,
        authDomain: config.authDomain,
        projectId: config.projectId,
        appId: config.appId,
      });
      const auth = getAuth(app);
      let firestore: Firestore;
      let persistentCacheEnabled = false;
      try {
        firestore = initializeFirestore(
          app,
          { localCache: persistentLocalCache({ tabManager: persistentMultipleTabManager() }) },
          config.firestoreDatabaseId,
        );
        persistentCacheEnabled = true;
      } catch {
        firestore = getFirestore(app, config.firestoreDatabaseId);
      }
      cachedClient = { app, auth, firestore, config, persistentCacheEnabled };
      return cachedClient;
    })().catch((err) => {
      clientPromise = null;
      throw err;
    });
  }
  return clientPromise;
}

export function getLoadedFirebaseClient(): FirebaseClient {
  if (!cachedClient) throw new Error('初期化が完了していません');
  return cachedClient;
}

export function handleFirestoreError(error: unknown, operationType: OperationType, path: string | null): never {
  const u = cachedClient?.auth.currentUser;
  const errInfo: FirestoreErrorInfo = {
    error: error instanceof Error ? error.message : String(error),
    operationType,
    path,
    authInfo: {
      userId: u?.uid,
      email: u?.email,
      emailVerified: u?.emailVerified,
      isAnonymous: u?.isAnonymous,
      tenantId: u?.tenantId,
      providerInfo: u?.providerData?.map((p) => ({ providerId: p.providerId, email: p.email })) || [],
    },
  };
  console.error('Firestore Error: ', JSON.stringify(errInfo));
  throw new Error(JSON.stringify(errInfo));
}
