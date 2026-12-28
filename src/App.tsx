import { Suspense, lazy, useEffect } from 'react';
import { NavLink, Route, Routes, useLocation, useNavigate } from 'react-router-dom';
import { AuthGate } from './auth/AuthGate';
import { SyncBanner } from './components/SyncBanner';
import { DataContext, Toaster } from './components/ui';
import { useAppData } from './db/schema';
import { Entry } from './pages/Entry';
import { History } from './pages/History';
import { Home } from './pages/Home';
import { Settings } from './pages/Settings';

import { IconBrandMark, IconHistory, IconHome, IconPlus, IconReports, IconSettings } from './components/Icons';

// グラフのライブラリが大きいので、集計画面は開いたときに読み込む
const Reports = lazy(() => import('./pages/Reports').then((m) => ({ default: m.Reports })));

function AppShell() {
  const data = useAppData();
  const navigate = useNavigate();
  const { pathname } = useLocation();

  // 画面を切り替えたときにスクロール位置を先頭へ戻す
  useEffect(() => {
    window.scrollTo(0, 0);
  }, [pathname]);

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
        <div className="loading-state" role="status">
          <div className="spinner" aria-hidden="true" />
          <p className="muted" style={{ margin: 0 }}>
            データを読み込み中…
          </p>
        </div>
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
                <Suspense
                  fallback={
                    <div className="loading-state" role="status">
                      <div className="spinner" aria-hidden="true" />
                      <p className="muted" style={{ margin: 0 }}>
                        読み込み中…
                      </p>
                    </div>
                  }
                >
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
          <div className="sidebar-brand">
            <span className="sidebar-brand-icon">
              <IconBrandMark size={26} />
            </span>
            <span>収支管理</span>
          </div>
          <nav aria-label="メニュー">
            <NavLink to="/" end>
              <IconHome size={20} />
              <span>ホーム</span>
            </NavLink>
            <NavLink to="/history">
              <IconHistory size={20} />
              <span>履歴</span>
            </NavLink>
            <NavLink to="/entry" className="add" aria-label="記録を入力">
              <span className="add-icon">
                <IconPlus size={20} />
              </span>
              <span className="add-label">記録を入力</span>
            </NavLink>
            <NavLink to="/reports">
              <IconReports size={20} />
              <span>集計</span>
            </NavLink>
            <NavLink to="/settings">
              <IconSettings size={20} />
              <span>設定</span>
            </NavLink>
          </nav>
          <div className="sidebar-hint">
            <kbd className="kbd">N</kbd>
            <span>キーで新規入力</span>
          </div>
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
