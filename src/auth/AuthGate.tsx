import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { GoogleAuthProvider, onAuthStateChanged, signInWithPopup, signOut, type User } from 'firebase/auth';
import { IconBrandMark, IconGoogle } from '../components/Icons';
import { getFirebaseClient } from '../db/firebase';
import { startSync } from '../db/schema';

const LAST_VERIFIED_UID_KEY = 'shushiLastVerifiedUid';

export interface AuthState {
  user: User;
  logout: () => Promise<void>;
}

const AuthContext = createContext<AuthState | null>(null);

export function useAuth(): AuthState {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('auth context unavailable');
  return ctx;
}

type GateStatus =
  | { phase: 'loading' }
  | { phase: 'config_error'; message: string }
  | { phase: 'signed_out'; error?: string; showOpenInBrowser?: boolean }
  | { phase: 'verifying'; user: User }
  | { phase: 'denied'; user: User; reason?: string }
  | { phase: 'allowed'; user: User };

function readLastVerifiedUid(): string | null {
  try {
    return localStorage.getItem(LAST_VERIFIED_UID_KEY);
  } catch {
    return null;
  }
}

function saveLastVerifiedUid(uid: string | null) {
  try {
    if (uid) localStorage.setItem(LAST_VERIFIED_UID_KEY, uid);
    else localStorage.removeItem(LAST_VERIFIED_UID_KEY);
  } catch {
    // 無視
  }
}

async function verifyWithServer(user: User): Promise<'allowed' | 'denied' | 'offline'> {
  if (!navigator.onLine) return 'offline';
  try {
    const idToken = await user.getIdToken();
    const res = await fetch('/api/auth/verify', {
      method: 'GET',
      headers: { Authorization: `Bearer ${idToken}` },
      cache: 'no-store',
    });
    if (res.ok) return 'allowed';
    if (res.status === 401 || res.status === 403) return 'denied';
    return 'offline';
  } catch {
    return 'offline';
  }
}

export function AuthGate({ children }: { children: ReactNode }) {
  const [status, setStatus] = useState<GateStatus>({ phase: 'loading' });
  const [signingIn, setSigningIn] = useState(false);
  const stopSyncRef = useRef<(() => void) | null>(null);
  const inEmbeddedFrame = typeof window !== 'undefined' && window.self !== window.top;

  const stopActiveSync = useCallback(() => {
    stopSyncRef.current?.();
    stopSyncRef.current = null;
  }, []);

  const authorizeUser = useCallback(
    async (user: User) => {
      const verdict = await verifyWithServer(user);
      if (verdict === 'allowed') {
        saveLastVerifiedUid(user.uid);
        stopActiveSync();
        stopSyncRef.current = startSync(user.uid);
        setStatus({ phase: 'allowed', user });
        return;
      }
      if (verdict === 'offline' && readLastVerifiedUid() === user.uid) {
        stopActiveSync();
        stopSyncRef.current = startSync(user.uid);
        setStatus({ phase: 'allowed', user });
        return;
      }
      saveLastVerifiedUid(null);
      stopActiveSync();
      setStatus({
        phase: 'denied',
        user,
        reason: verdict === 'offline' ? '初回確認にはインターネット接続が必要です。' : undefined,
      });
    },
    [stopActiveSync],
  );

  useEffect(() => {
    // 127.0.0.1 は Google ログインの許可ドメイン対象外のため localhost へ正規化
    const currentUrl = new URL(window.location.href);
    if (currentUrl.hostname === '127.0.0.1') {
      currentUrl.hostname = 'localhost';
      window.location.replace(currentUrl.toString());
      return;
    }

    let cancelled = false;
    let unsubAuth: (() => void) | null = null;

    void getFirebaseClient()
      .then(({ auth }) => {
        if (cancelled) return;
        unsubAuth = onAuthStateChanged(auth, (user) => {
          if (cancelled) return;
          if (!user) {
            stopActiveSync();
            setStatus({ phase: 'signed_out' });
            return;
          }
          setStatus({ phase: 'verifying', user });
          void authorizeUser(user);
        });
      })
      .catch((err) => {
        if (cancelled) return;
        setStatus({ phase: 'config_error', message: err instanceof Error ? err.message : String(err) });
      });

    return () => {
      cancelled = true;
      unsubAuth?.();
      stopActiveSync();
    };
  }, [authorizeUser, stopActiveSync]);

  // オフライン中に許可済みキャッシュで開いたあと、オンライン復帰時にサーバー再検証を行う
  useEffect(() => {
    if (status.phase !== 'allowed') return;
    const onOnline = () => {
      void verifyWithServer(status.user).then((verdict) => {
        if (verdict === 'denied') {
          saveLastVerifiedUid(null);
          stopActiveSync();
          setStatus({ phase: 'denied', user: status.user });
        }
      });
    };
    window.addEventListener('online', onOnline);
    return () => window.removeEventListener('online', onOnline);
  }, [status, stopActiveSync]);

  const signIn = async () => {
    setSigningIn(true);
    try {
      const currentUrl = new URL(window.location.href);
      if (currentUrl.hostname === '127.0.0.1') {
        currentUrl.hostname = 'localhost';
        window.location.replace(currentUrl.toString());
        return;
      }
      const { auth } = await getFirebaseClient();
      const provider = new GoogleAuthProvider();
      provider.setCustomParameters({ prompt: 'select_account' });
      await signInWithPopup(auth, provider);
    } catch (err) {
      const code = typeof err === 'object' && err && 'code' in err ? String((err as { code?: unknown }).code) : '';
      const popupIssue =
        inEmbeddedFrame ||
        code === 'auth/popup-blocked' ||
        code === 'auth/popup-closed-by-user' ||
        code === 'auth/cancelled-popup-request' ||
        code === 'auth/unauthorized-domain';
      setStatus({
        phase: 'signed_out',
        error:
          code === 'auth/popup-closed-by-user'
            ? 'ログイン画面が閉じられました。もう一度お試しください。'
            : 'Google ログインに失敗しました。ブラウザで直接開いてお試しください。',
        showOpenInBrowser: popupIssue,
      });
    } finally {
      setSigningIn(false);
    }
  };

  const logout = useCallback(async () => {
    saveLastVerifiedUid(null);
    stopActiveSync();
    const { auth } = await getFirebaseClient();
    await signOut(auth);
    setStatus({ phase: 'signed_out' });
  }, [stopActiveSync]);

  const standaloneUrl = typeof window !== 'undefined' ? window.location.href : '/';

  const brandHeader = (
    <div className="auth-brand">
      <span className="auth-brand-icon">
        <IconBrandMark size={34} />
      </span>
      <h1>収支管理</h1>
    </div>
  );

  if (status.phase === 'loading' || status.phase === 'verifying') {
    return (
      <main className="auth-shell">
        <div className="auth-card">
          {brandHeader}
          <div className="loading-state" role="status" style={{ padding: '24px 0' }}>
            <div className="spinner" aria-hidden="true" />
            <p className="muted" style={{ margin: 0 }}>
              読み込み中…
            </p>
          </div>
        </div>
      </main>
    );
  }

  if (status.phase === 'config_error') {
    return (
      <main className="auth-shell">
        <div className="auth-card">
          {brandHeader}
          <p className="error" role="alert">
            {status.message}
          </p>
          <div className="actions">
            <button type="button" className="btn block" onClick={() => window.location.reload()}>
              再読み込み
            </button>
          </div>
        </div>
      </main>
    );
  }

  if (status.phase === 'signed_out') {
    return (
      <main className="auth-shell">
        <div className="auth-card">
          {brandHeader}
          <p className="auth-lead">スマホとPCで同じ収支データを同期して使うための専用アプリです。</p>
          <p className="sub" style={{ marginTop: 0 }}>
            許可された Google アカウントでログインしてください。
          </p>
          {status.error && (
            <p className="error" role="alert">
              {status.error}
            </p>
          )}
          <div className="actions" style={{ marginTop: 18 }}>
            <button type="button" className="btn primary block" disabled={signingIn} onClick={() => void signIn()}>
              {!signingIn && (
                <span
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    width: 24,
                    height: 24,
                    borderRadius: '50%',
                    background: '#ffffff',
                  }}
                >
                  <IconGoogle size={15} />
                </span>
              )}
              <span>{signingIn ? 'ログイン中…' : 'Google でログイン'}</span>
            </button>
          </div>
          {(inEmbeddedFrame || status.showOpenInBrowser) && (
            <p className="sub" style={{ marginTop: 14, marginBottom: 0 }}>
              ログイン画面が開かない場合は{' '}
              <a href={standaloneUrl} target="_blank" rel="noopener noreferrer">
                ブラウザで開いてログイン
              </a>
              してください。
            </p>
          )}
        </div>
      </main>
    );
  }

  if (status.phase === 'denied') {
    return (
      <main className="auth-shell">
        <div className="auth-card">
          {brandHeader}
          <p className="error" role="alert">
            この Google アカウントにはアクセス権限がありません。
          </p>
          {status.user.email && <p className="sub">現在のログイン: {status.user.email}</p>}
          {status.reason && <p className="sub">{status.reason}</p>}
          <p className="sub">許可されたアカウントでログインし直してください。</p>
          <div className="actions" style={{ marginTop: 16 }}>
            <button type="button" className="btn block" onClick={() => void logout()}>
              ログアウトして別のアカウントを選ぶ
            </button>
          </div>
        </div>
      </main>
    );
  }

  return <AuthContext.Provider value={{ user: status.user, logout }}>{children}</AuthContext.Provider>;
}
