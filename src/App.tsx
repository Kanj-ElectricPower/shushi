import { Suspense, lazy, useEffect } from 'react';
import { NavLink, Route, Routes, useNavigate } from 'react-router-dom';
import { AuthGate } from './auth/AuthGate';
import { SyncBanner } from './components/SyncBanner';
import { DataContext, Toaster } from './components/ui';
import { useAppData } from './db/schema';
import { Entry } from './pages/Entry';
import { History } from './pages/History';
import { Home } from './pages/Home';
import { Settings } from './pages/Settings';

// グラフのライブラリが大きいので、集計画面は開いたときに読み込む
const Reports = lazy(() => import('./pages/Reports').then((m) => ({ default: m.Reports })));

function AppShell() {
  const data = useAppData();
  const navigate = useNavigate();

  // PC 操作用: 入力欄にフォーカスがないときに n キーで新規記録を開く
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'n' || e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return;
      const el = document.activeElement as HTMLElement | null;
      if (el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT' || el.isContentEditable)) {
        return;
      }
      e.preventDefault();
      navigate('/entry');
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [navigate]);

  if (!data) {
    return (
      <main className="app">
        <SyncBanner />
        <p className="muted">データを読み込み中…</p>
      </main>
    );
  }
  return (
    <DataContext.Provider value={data}>
      <div className="app-layout">
        <main className="app">
          <SyncBanner />
          <Routes>
            <Route path="/" element={<Home />} />
            <Route path="/history" element={<History />} />
            <Route path="/entry" element={<Entry />} />
            <Route path="/entry/:id" element={<Entry />} />
            <Route
              path="/reports"
              element={
                <Suspense fallback={<p className="muted">読み込み中…</p>}>
                  <Reports />
                </Suspense>
              }
            />
            <Route path="/settings" element={<Settings />} />
            <Route path="/settings/:section" element={<Settings />} />
          </Routes>
        </main>
        <Toaster />
        <div className="tabbar">
          <div className="sidebar-brand">収支管理</div>
          <nav aria-label="メニュー">
            <NavLink to="/" end>
              ホーム
            </NavLink>
            <NavLink to="/history">履歴</NavLink>
            <NavLink to="/entry" className="add" aria-label="記録を入力">
              <span>＋</span>
              <span className="add-label">記録を入力</span>
            </NavLink>
            <NavLink to="/reports">集計</NavLink>
            <NavLink to="/settings">設定</NavLink>
          </nav>
          <div className="sidebar-hint">ショートカット: N で新規入力</div>
        </div>
      </div>
    </DataContext.Provider>
  );
}

export function App() {
  return (
    <AuthGate>
      <AppShell />
    </AuthGate>
  );
}
