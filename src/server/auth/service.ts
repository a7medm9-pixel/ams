import { randomBytes } from 'node:crypto';
import { config } from '../env';
import { decryptSecret, encryptSecret, hashPassword, randomToken, sha256Hex, tidyPassword, verifyPassword } from '../crypto';
import { audit, inTx, makeCtx, requireActor, assertCan, type Actor, type Ctx } from '../ctx';
import type { Db, Queryable } from '../db';
import { AppError, badRequest, forbidden, notFound, unauthorized } from '../errors';
import { loadActor } from '../rbac';
import { loadSettings } from '../settings';
import { generateTotpSecret, otpauthUri, verifyTotp } from './totp';

export interface AuthResult {
  actor: Actor;
  sessionId: string;
  mustChangePassword: boolean;
  /** 2FA applies to this user (enrolled, or their role requires it) */
  mfaRequired: boolean;
  mfaEnrolled: boolean;
}

let dummyHash: string | null = null;

const COMMON = new Set(['password', '1234567890', 'qwertyuiop', 'password1', 'asgroup123', '0123456789', 'iloveyou12']);

export async function checkPasswordPolicy(q: Queryable, raw: string, username?: string) {
  const s = await loadSettings(q);
  const password = tidyPassword(raw);
  const min = s.get<number>('security.password_min_length');
  if (password.length < min) throw badRequest('WEAK_PASSWORD', `كلمة المرور يجب ألا تقل عن ${min} أحرف`);
  if (COMMON.has(password.toLowerCase()) || (username && password.toLowerCase().includes(username.toLowerCase()))) {
    throw badRequest('WEAK_PASSWORD', 'كلمة المرور سهلة التخمين');
  }
  if (!/[A-Za-z؀-ۿ]/.test(password) || !/\d/.test(password)) {
    throw badRequest('WEAK_PASSWORD', 'كلمة المرور يجب أن تحتوي على أحرف وأرقام');
  }
}

/** Resolves a session token to the acting user. Returns null for unknown / expired / revoked / disabled. */
export async function authenticate(db: Db | Queryable, token: string | undefined | null, now = new Date()): Promise<AuthResult | null> {
  if (!token) return null;
  const row = (
    await db.query<{ session_id: string; user_id: string; mfa_verified: boolean; must_change_password: boolean; totp_enabled: boolean; last_seen_at: Date }>(
      `SELECT s.id AS session_id, s.user_id, s.mfa_verified, s.last_seen_at, u.must_change_password, u.totp_enabled
         FROM sessions s JOIN users u ON u.id = s.user_id
        WHERE s.token_hash = $1 AND s.revoked_at IS NULL AND s.expires_at > $2 AND u.is_active`,
      [sha256Hex(token), now],
    )
  ).rows[0];
  if (!row) return null;
  const actor = await loadActor(db, row.user_id, row.mfa_verified);
  if (!actor) return null;
  if (now.getTime() - new Date(row.last_seen_at).getTime() > 5 * 60_000) {
    await db.query('UPDATE sessions SET last_seen_at = $2 WHERE id = $1', [row.session_id, now]);
  }
  const s = await loadSettings(db);
  const roles2fa = s.get<string[]>('security.require_2fa_roles');
  const mfaRequired = row.totp_enabled || actor.roles.some((r) => roles2fa.includes(r));
  return { actor, sessionId: row.session_id, mustChangePassword: row.must_change_password, mfaRequired, mfaEnrolled: row.totp_enabled };
}

export interface LoginResult {
  token: string;
  expiresAt: Date;
  /** the second step is still to be done for this session (false on a remembered device) */
  mfaRequired: boolean;
  mfaEnrolled: boolean;
  mustChangePassword: boolean;
  user: { id: string; username: string; fullName: string };
}

/** `deviceToken`: what this browser kept from an earlier sign-in where the person asked not to be asked for the code again. */
export async function login(ctx: Ctx, input: { username: string; password: string }, deviceToken?: string | null): Promise<LoginResult> {
  const username = input.username.trim().toLowerCase();
  const now = ctx.now();
  const s = await loadSettings(ctx.db);
  const user = (
    await ctx.db.query<{
      id: string; username: string; full_name: string; password_hash: string | null; is_active: boolean;
      failed_login_count: number; locked_until: Date | null; must_change_password: boolean; totp_enabled: boolean;
    }>(
      `SELECT id, username, full_name, password_hash, is_active, failed_login_count, locked_until, must_change_password, totp_enabled
         FROM users WHERE username = $1`,
      [username],
    )
  ).rows[0];

  const logEvent = (userId: string | null, success: boolean, reason: string | null) =>
    ctx.db.query('INSERT INTO login_events(user_id, username, success, reason, ip, user_agent, at) VALUES ($1,$2,$3,$4,$5,$6,$7)', [
      userId, username, success, reason, ctx.ip ?? null, ctx.userAgent ?? null, now,
    ]);

  if (!user) {
    dummyHash ??= await hashPassword('dummy-password-for-timing');
    await verifyPassword(input.password, dummyHash); // equalise timing: no username enumeration
    await logEvent(null, false, 'unknown_user');
    throw new AppError('INVALID_CREDENTIALS', 'بيانات الدخول غير صحيحة', 401);
  }
  if (user.locked_until && new Date(user.locked_until) > now) {
    await logEvent(user.id, false, 'locked');
    throw new AppError('ACCOUNT_LOCKED', 'الحساب مقفل مؤقتاً بسبب محاولات فاشلة. حاول لاحقاً.', 429, { until: user.locked_until });
  }
  const ok = await verifyPassword(input.password, user.password_hash);
  if (!ok) {
    const max = s.get<number>('security.max_failed_logins');
    const fails = user.failed_login_count + 1;
    const lock = fails >= max ? new Date(now.getTime() + s.get<number>('security.lock_minutes') * 60_000) : null;
    await ctx.db.query('UPDATE users SET failed_login_count = $2, locked_until = $3 WHERE id = $1', [user.id, lock ? 0 : fails, lock]);
    await logEvent(user.id, false, lock ? 'locked_now' : 'bad_password');
    throw new AppError('INVALID_CREDENTIALS', 'بيانات الدخول غير صحيحة', 401);
  }
  if (!user.is_active) {
    await logEvent(user.id, false, 'disabled');
    throw new AppError('ACCOUNT_DISABLED', 'هذا الحساب معطّل. تواصل مع الإدارة.', 403);
  }

  const token = randomToken(32);
  const expiresAt = new Date(now.getTime() + s.get<number>('security.session_hours') * 3600_000);
  const roles = (await ctx.db.query<{ key: string }>('SELECT r.key FROM user_roles ur JOIN roles r ON r.id = ur.role_id WHERE ur.user_id = $1', [user.id])).rows.map((r) => r.key);
  const trusted = user.totp_enabled && (await onTrustedDevice(ctx.db, user.id, deviceToken, s.get<number>('security.trusted_device_days'), now));
  const mfaRequired = !trusted && (user.totp_enabled || roles.some((r) => s.get<string[]>('security.require_2fa_roles').includes(r)));
  await ctx.db.tx(async (tx) => {
    await tx.query(
      `INSERT INTO sessions(user_id, token_hash, mfa_verified, ip, user_agent, created_at, last_seen_at, expires_at)
       VALUES ($1,$2,$3,$4,$5,$6,$6,$7)`,
      [user.id, sha256Hex(token), !mfaRequired, ctx.ip ?? null, ctx.userAgent ?? null, now, expiresAt],
    );
    await tx.query('UPDATE users SET failed_login_count = 0, locked_until = NULL, last_login_at = $2, last_login_ip = $3 WHERE id = $1', [user.id, now, ctx.ip ?? null]);
    await tx.query('INSERT INTO login_events(user_id, username, success, reason, ip, user_agent, at) VALUES ($1,$2,true,NULL,$3,$4,$5)', [user.id, username, ctx.ip ?? null, ctx.userAgent ?? null, now]);
  });
  return {
    token, expiresAt, mfaRequired, mfaEnrolled: user.totp_enabled, mustChangePassword: user.must_change_password,
    user: { id: user.id, username: user.username, fullName: user.full_name },
  };
}

export async function logout(db: Db, token: string | undefined | null) {
  if (!token) return;
  await db.query('UPDATE sessions SET revoked_at = now() WHERE token_hash = $1 AND revoked_at IS NULL', [sha256Hex(token)]);
}

/** Signs the user out everywhere; remembered devices are forgotten too, so the code is asked for again on every one of them. */
export async function revokeUserSessions(q: Queryable, userId: string, exceptTokenHash?: string) {
  await q.query('UPDATE sessions SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL AND ($2::text IS NULL OR token_hash <> $2)', [userId, exceptTokenHash ?? null]);
  await q.query('DELETE FROM trusted_devices WHERE user_id = $1', [userId]);
}

/** True when this browser was remembered for this very user and the period has not passed (a shorter setting applies at once). */
async function onTrustedDevice(q: Queryable, userId: string, token: string | null | undefined, days: number, now: Date): Promise<boolean> {
  if (!token || days <= 0) return false;
  const r = await q.query('UPDATE trusted_devices SET last_used_at = $3 WHERE token_hash = $1 AND user_id = $2 AND created_at > $4', [
    sha256Hex(token), userId, now, new Date(now.getTime() - days * 86_400_000),
  ]);
  return (r.rowCount ?? 0) > 0;
}

// ───────────────────────── second factor ─────────────────────────
function newRecoveryCodes(): { plain: string[]; hashes: string[] } {
  const plain = Array.from({ length: 10 }, () => randomBytes(5).toString('hex').toUpperCase().replace(/(.{5})(.{5})/, '$1-$2'));
  return { plain, hashes: plain.map((c) => sha256Hex(c.replace('-', ''))) };
}

export async function beginTotpEnrollment(ctx: Ctx) {
  const a = requireActor(ctx);
  // an account that already has a second step may only replace it after passing it
  const cur = (await ctx.db.query<{ totp_enabled: boolean }>('SELECT totp_enabled FROM users WHERE id = $1', [a.id])).rows[0];
  if (cur?.totp_enabled && !a.mfaVerified) throw new AppError('MFA_REQUIRED', 'أدخل رمز المصادقة الثنائية لإكمال الدخول', 403, { enrolled: true });
  const secret = generateTotpSecret();
  await ctx.db.query('UPDATE users SET totp_secret_enc = $2, totp_enabled = false WHERE id = $1', [a.id, encryptSecret(secret, 'totp')]);
  const s = await loadSettings(ctx.db);
  return { secret, uri: otpauthUri(s.get<string>('company.name'), a.username, secret) };
}

export async function confirmTotpEnrollment(ctx: Ctx, sessionToken: string, code: string) {
  const a = requireActor(ctx);
  const row = (await ctx.db.query<{ totp_secret_enc: string | null }>('SELECT totp_secret_enc FROM users WHERE id = $1', [a.id])).rows[0];
  if (!row?.totp_secret_enc) throw badRequest('NO_ENROLLMENT', 'ابدأ إعداد المصادقة الثنائية أولاً');
  if (!verifyTotp(decryptSecret(row.totp_secret_enc, 'totp'), code, ctx.now().getTime())) throw badRequest('INVALID_CODE', 'رمز التحقق غير صحيح');
  const rc = newRecoveryCodes();
  await ctx.db.tx(async (tx) => {
    await tx.query('UPDATE users SET totp_enabled = true, recovery_codes = $2::jsonb WHERE id = $1', [a.id, JSON.stringify(rc.hashes)]);
    await tx.query('UPDATE sessions SET mfa_verified = true WHERE token_hash = $1', [sha256Hex(sessionToken)]);
    await tx.query('DELETE FROM trusted_devices WHERE user_id = $1', [a.id]);
  });
  return { recoveryCodes: rc.plain };
}

/**
 * Completes login for an enrolled user: a TOTP code or a one-time recovery code. With `trustDevice` the browser gets a token that stands
 * for the code (not for the password) at its next sign-ins, for the period set in the settings.
 */
export async function verifySessionMfa(ctx: Ctx, sessionToken: string, code: string, trustDevice = false): Promise<{ deviceToken: string; expiresAt: Date } | null> {
  const a = requireActor(ctx);
  const row = (await ctx.db.query<{ totp_secret_enc: string | null; totp_enabled: boolean; recovery_codes: string[] }>(
    'SELECT totp_secret_enc, totp_enabled, recovery_codes FROM users WHERE id = $1', [a.id])).rows[0];
  if (!row?.totp_enabled || !row.totp_secret_enc) throw badRequest('NO_ENROLLMENT', 'المصادقة الثنائية غير مفعّلة لهذا الحساب');
  let ok = verifyTotp(decryptSecret(row.totp_secret_enc, 'totp'), code, ctx.now().getTime());
  if (!ok) {
    const h = sha256Hex(code.replace(/[\s-]/g, '').toUpperCase());
    const codes = row.recovery_codes ?? [];
    if (codes.includes(h)) {
      ok = true;
      await ctx.db.query('UPDATE users SET recovery_codes = $2::jsonb WHERE id = $1', [a.id, JSON.stringify(codes.filter((c) => c !== h))]);
    }
  }
  if (!ok) {
    await ctx.db.query('INSERT INTO login_events(user_id, username, success, reason, ip, at) VALUES ($1,$2,false,$3,$4,$5)', [a.id, a.username, 'bad_2fa', ctx.ip ?? null, ctx.now()]);
    throw new AppError('INVALID_CODE', 'رمز التحقق غير صحيح', 401);
  }
  await ctx.db.query('UPDATE sessions SET mfa_verified = true WHERE token_hash = $1', [sha256Hex(sessionToken)]);
  const days = trustDevice ? (await loadSettings(ctx.db)).get<number>('security.trusted_device_days') : 0;
  if (days <= 0) return null;
  const deviceToken = randomToken(32);
  const now = ctx.now();
  await inTx(ctx, async (tx, c) => {
    await tx.query('INSERT INTO trusted_devices(user_id, token_hash, ip, user_agent, created_at, last_used_at) VALUES ($1,$2,$3,$4,$5,$5)', [a.id, sha256Hex(deviceToken), ctx.ip ?? null, ctx.userAgent ?? null, now]);
    await audit(c, { action: 'user.trust_device', entityType: 'users', entityId: a.id, after: { days } });
  });
  return { deviceToken, expiresAt: new Date(now.getTime() + days * 86_400_000) };
}

export async function resetUserTotp(ctx: Ctx, userId: string, reason: string) {
  assertCan(ctx, 'team.manage');
  await inTx(ctx, async (tx, c) => {
    await tx.query("UPDATE users SET totp_secret_enc = NULL, totp_enabled = false, recovery_codes = '[]'::jsonb WHERE id = $1", [userId]);
    await revokeUserSessions(tx, userId);
    await audit(c, { action: 'user.reset_2fa', entityType: 'users', entityId: userId, reason });
  });
}

// ───────────────────────── passwords ─────────────────────────
export async function changeOwnPassword(ctx: Ctx, currentToken: string, input: { current: string; next: string }) {
  const a = requireActor(ctx);
  const u = (await ctx.db.query<{ password_hash: string | null }>('SELECT password_hash FROM users WHERE id = $1', [a.id])).rows[0];
  if (!(await verifyPassword(input.current, u?.password_hash))) throw new AppError('INVALID_CREDENTIALS', 'كلمة المرور الحالية غير صحيحة', 401);
  if (tidyPassword(input.next) === tidyPassword(input.current)) throw new AppError('SAME_PASSWORD', 'اختر كلمة مرور مختلفة عن الحالية', 400);
  await checkPasswordPolicy(ctx.db, input.next, a.username);
  const hash = await hashPassword(input.next);
  await ctx.db.tx(async (tx) => {
    await tx.query('UPDATE users SET password_hash = $2, must_change_password = false WHERE id = $1', [a.id, hash]);
    await revokeUserSessions(tx, a.id, sha256Hex(currentToken));
  });
}

export async function createPasswordResetLink(ctx: Ctx, userId: string) {
  assertCan(ctx, 'team.manage');
  const u = (await ctx.db.query('SELECT id FROM users WHERE id = $1', [userId])).rows[0];
  if (!u) throw notFound('المستخدم');
  const token = randomToken(32);
  const expiresAt = new Date(ctx.now().getTime() + 60 * 60_000);
  await inTx(ctx, async (tx, c) => {
    await tx.query('INSERT INTO password_resets(user_id, token_hash, created_by, expires_at) VALUES ($1,$2,$3,$4)', [userId, sha256Hex(token), c.actor!.id, expiresAt]);
    await audit(c, { action: 'user.reset_link', entityType: 'users', entityId: userId });
  });
  // Delivery by e-mail/WhatsApp is not configured: the admin hands the link to the employee securely.
  return { token, url: `${config.appUrl}/reset-password?token=${token}`, expiresAt };
}

export async function consumePasswordReset(db: Db, input: { token: string; password: string }, now = new Date()) {
  const row = (
    await db.query<{ id: string; user_id: string; username: string }>(
      `SELECT pr.id, pr.user_id, u.username FROM password_resets pr JOIN users u ON u.id = pr.user_id
        WHERE pr.token_hash = $1 AND pr.used_at IS NULL AND pr.expires_at > $2 AND u.is_active`,
      [sha256Hex(input.token), now],
    )
  ).rows[0];
  if (!row) throw new AppError('INVALID_RESET', 'رابط الاستعادة غير صالح أو منتهي', 400);
  await checkPasswordPolicy(db, input.password, row.username);
  const hash = await hashPassword(input.password);
  await db.tx(async (tx) => {
    await tx.query('UPDATE users SET password_hash = $2, must_change_password = false, failed_login_count = 0, locked_until = NULL WHERE id = $1', [row.user_id, hash]);
    await tx.query('UPDATE password_resets SET used_at = $2 WHERE id = $1', [row.id, now]);
    await revokeUserSessions(tx, row.user_id);
  });
}

export const systemCtx = (db: Db) => makeCtx(db, null);
export { forbidden, unauthorized };
