import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { initializeApp, getApps } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { getFirestore } from 'firebase-admin/firestore';
import { createAuthMiddleware } from './server/auth.js';
import { createIngestHandler, createScopedIngestStore } from './server/ingest.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const distDir = path.join(__dirname, 'dist');

function loadFirebasePublicConfig() {
  const configPath = path.join(__dirname, 'firebase-applet-config.json');
  let fileConfig = {};
  if (fs.existsSync(configPath)) {
    fileConfig = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  }
  const projectId = process.env.FIREBASE_PROJECT_ID || fileConfig.projectId || '';
  const apiKey = process.env.FIREBASE_API_KEY || fileConfig.apiKey || '';
  const authDomain = process.env.FIREBASE_AUTH_DOMAIN || fileConfig.authDomain || '';
  const appId = process.env.FIREBASE_APP_ID || fileConfig.appId || '';
  const firestoreDatabaseId = process.env.FIRESTORE_DATABASE_ID || fileConfig.firestoreDatabaseId || '';
  return { apiKey, authDomain, projectId, appId, firestoreDatabaseId };
}

const firebaseConfig = loadFirebasePublicConfig();
const adminApp =
  getApps().length > 0 ? getApps()[0] : initializeApp(firebaseConfig.projectId ? { projectId: firebaseConfig.projectId } : {});
const adminAuth = getAuth(adminApp);
const adminFirestore = firebaseConfig.firestoreDatabaseId
  ? getFirestore(adminApp, firebaseConfig.firestoreDatabaseId)
  : getFirestore(adminApp);

const app = express();
app.disable('x-powered-by');

app.use((_req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  // Google ログインのポップアップが正常に閉じるよう same-origin-allow-popups を指定
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin-allow-popups');
  next();
});

app.get('/api/health', (_req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.json({ ok: true });
});

app.get('/api/config', (_req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  if (!firebaseConfig.apiKey || !firebaseConfig.projectId || !firebaseConfig.firestoreDatabaseId) {
    res.status(503).json({ error: 'firebase_not_configured' });
    return;
  }
  res.json({ firebase: firebaseConfig });
});

const requireAllowedUser = createAuthMiddleware((token) => adminAuth.verifyIdToken(token));

app.get('/api/auth/verify', requireAllowedUser, (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.json({
    allowed: true,
    uid: req.authUser.uid,
    email: req.authUser.email,
  });
});

// 外部（GAS）からのカード通知受け取り口: 確認待ち明細の追加と受信メタ更新のみ許可
const ingestHandler = createIngestHandler({
  getStore: (ownerUid) => createScopedIngestStore(adminFirestore, ownerUid),
});
app.post(
  '/api/ingest/card-notifications',
  express.json({ limit: '64kb', strict: true }),
  (err, _req, res, next) => {
    if (err) {
      res.status(400).json({ ok: false, error: 'invalid_json' });
      return;
    }
    next();
  },
  ingestHandler,
);

app.use('/api', (_req, res) => {
  res.status(404).json({ error: 'not_found' });
});

app.use(
  express.static(distDir, {
    index: false,
    setHeaders(res, filePath) {
      if (filePath.endsWith('sw.js') || filePath.endsWith('registerSW.js') || filePath.endsWith('index.html')) {
        res.setHeader('Cache-Control', 'no-cache');
      }
    },
  }),
);

app.get(/.*/, (_req, res) => {
  res.setHeader('Cache-Control', 'no-cache');
  res.sendFile(path.join(distDir, 'index.html'));
});

const port = Number(process.env.PORT) || 8080;
const host = process.env.K_SERVICE ? '0.0.0.0' : '127.0.0.1';

app.listen(port, host, () => {
  console.log(`Server listening on http://localhost:${port}`);
});
