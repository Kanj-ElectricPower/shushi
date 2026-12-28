/**
 * サーバー側のアクセス制限（許可された単一 Google アカウントのみ許可）。
 * 環境変数 ALLOWED_EMAIL / ALLOWED_UID が未設定のときは安全側（全員拒否）にする。
 */

export function parseAllowedConfig(env = process.env) {
  const email = (env.ALLOWED_EMAIL ?? '').trim().toLowerCase();
  const uid = (env.ALLOWED_UID ?? '').trim();
  return {
    email: email || undefined,
    uid: uid || undefined,
    configured: Boolean(email || uid),
  };
}

export function extractBearerToken(authorizationHeader) {
  if (typeof authorizationHeader !== 'string') return undefined;
  const match = authorizationHeader.match(/^Bearer\s+(\S+)$/i);
  return match?.[1];
}

export function evaluateAuthorizedUser(decodedToken, allowedConfig) {
  if (!allowedConfig.configured) {
    return { allowed: false, status: 403, reason: 'access_not_configured' };
  }
  if (!decodedToken || typeof decodedToken.uid !== 'string' || !decodedToken.uid) {
    return { allowed: false, status: 401, reason: 'invalid_token' };
  }
  if (decodedToken.email_verified !== true) {
    return { allowed: false, status: 403, reason: 'email_not_verified' };
  }
  const tokenEmail = typeof decodedToken.email === 'string' ? decodedToken.email.trim().toLowerCase() : '';
  if (allowedConfig.email && tokenEmail !== allowedConfig.email) {
    return { allowed: false, status: 403, reason: 'forbidden_account' };
  }
  if (allowedConfig.uid && decodedToken.uid !== allowedConfig.uid) {
    return { allowed: false, status: 403, reason: 'forbidden_account' };
  }
  return {
    allowed: true,
    status: 200,
    uid: decodedToken.uid,
    email: tokenEmail,
  };
}

export function createAuthMiddleware(verifyIdToken, env = process.env) {
  const allowedConfig = parseAllowedConfig(env);
  return async (req, res, next) => {
    const token = extractBearerToken(req.headers?.authorization);
    if (!token) {
      res.status(401).json({ allowed: false, error: 'missing_token' });
      return;
    }
    let decoded;
    try {
      decoded = await verifyIdToken(token);
    } catch {
      res.status(401).json({ allowed: false, error: 'invalid_token' });
      return;
    }
    const result = evaluateAuthorizedUser(decoded, allowedConfig);
    if (!result.allowed) {
      res.status(result.status).json({ allowed: false, error: result.reason });
      return;
    }
    req.authUser = { uid: result.uid, email: result.email };
    next();
  };
}
