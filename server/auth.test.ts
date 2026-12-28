import { describe, expect, it, vi } from 'vitest';
import { createAuthMiddleware, evaluateAuthorizedUser, extractBearerToken, parseAllowedConfig } from './auth.js';

function mockRes() {
  const res = {
    statusCode: 200,
    body: undefined as unknown,
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    json(payload: unknown) {
      this.body = payload;
      return this;
    },
  };
  return res;
}

describe('server/auth', () => {
  it('ALLOWED_EMAIL と ALLOWED_UID が未設定なら安全側で全員拒否する', () => {
    const cfg = parseAllowedConfig({});
    expect(cfg.configured).toBe(false);
    const res = evaluateAuthorizedUser({ uid: 'u1', email: 'owner@example.test', email_verified: true }, cfg);
    expect(res).toEqual({ allowed: false, status: 403, reason: 'access_not_configured' });
  });

  it('許可メールアドレスのみ 200 で許可し、大文字小文字を区別しない', () => {
    const cfg = parseAllowedConfig({ ALLOWED_EMAIL: ' Owner@Example.Test ' });
    expect(evaluateAuthorizedUser({ uid: 'u1', email: 'owner@example.test', email_verified: true }, cfg)).toEqual({
      allowed: true,
      status: 200,
      uid: 'u1',
      email: 'owner@example.test',
    });
    expect(evaluateAuthorizedUser({ uid: 'u2', email: 'other@example.test', email_verified: true }, cfg)).toEqual({
      allowed: false,
      status: 403,
      reason: 'forbidden_account',
    });
  });

  it('メール未確認のトークンは同一メールでも 403 で拒否する', () => {
    const cfg = parseAllowedConfig({ ALLOWED_EMAIL: 'owner@example.test' });
    expect(evaluateAuthorizedUser({ uid: 'u1', email: 'owner@example.test', email_verified: false }, cfg)).toEqual({
      allowed: false,
      status: 403,
      reason: 'email_not_verified',
    });
  });

  it('ALLOWED_UID が指定されている場合はメールと UID の両方一致が必要', () => {
    const cfg = parseAllowedConfig({ ALLOWED_EMAIL: 'owner@example.test', ALLOWED_UID: 'uid-owner' });
    expect(evaluateAuthorizedUser({ uid: 'uid-other', email: 'owner@example.test', email_verified: true }, cfg).status).toBe(403);
    expect(evaluateAuthorizedUser({ uid: 'uid-owner', email: 'owner@example.test', email_verified: true }, cfg).allowed).toBe(true);
  });

  it('Bearer トークン抽出と Express ミドルウェアの 401 / 403 / 200 を検証する', async () => {
    expect(extractBearerToken('Bearer abc.def.ghi')).toBe('abc.def.ghi');
    expect(extractBearerToken('Basic xyz')).toBeUndefined();

    const verify = vi.fn(async (token: string) => {
      if (token === 'owner-token') return { uid: 'uid-1', email: 'owner@example.test', email_verified: true };
      if (token === 'other-token') return { uid: 'uid-2', email: 'intruder@example.test', email_verified: true };
      throw new Error('bad token');
    });
    const mw = createAuthMiddleware(verify, { ALLOWED_EMAIL: 'owner@example.test' });

    // トークンなし -> 401
    const res1 = mockRes();
    const next1 = vi.fn();
    await mw({ headers: {} }, res1, next1);
    expect(res1.statusCode).toBe(401);
    expect(next1).not.toHaveBeenCalled();

    // 不正トークン -> 401
    const res2 = mockRes();
    const next2 = vi.fn();
    await mw({ headers: { authorization: 'Bearer invalid' } }, res2, next2);
    expect(res2.statusCode).toBe(401);
    expect(next2).not.toHaveBeenCalled();

    // 別アカウント -> 403
    const res3 = mockRes();
    const next3 = vi.fn();
    await mw({ headers: { authorization: 'Bearer other-token' } }, res3, next3);
    expect(res3.statusCode).toBe(403);
    expect(next3).not.toHaveBeenCalled();

    // 許可アカウント -> 200 (next 呼び出し)
    const req4: { headers: { authorization: string }; authUser?: unknown } = { headers: { authorization: 'Bearer owner-token' } };
    const res4 = mockRes();
    const next4 = vi.fn();
    await mw(req4, res4, next4);
    expect(next4).toHaveBeenCalledTimes(1);
    expect(req4.authUser).toEqual({ uid: 'uid-1', email: 'owner@example.test' });
  });
});
