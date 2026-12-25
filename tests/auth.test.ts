import { describe, expect, it, beforeAll, afterAll } from 'vitest';
import { totp, verifyTotp, generateTotpSecret, base32Decode } from '@/server/auth/totp';
import { crockford32, deriveTrackingToken, formatTrackingToken, normalizeCode, trackingTokenHash, hashPassword, verifyPassword, encryptSecret, decryptSecret } from '@/server/crypto';
import { normalizePhone, requirePhone, waDigits } from '@/server/phone';
import { authenticate, login, logout, beginTotpEnrollment, confirmTotpEnrollment, verifySessionMfa, consumePasswordReset, createPasswordResetLink, changeOwnPassword } from '@/server/auth/service';
import { makeCtx } from '@/server/ctx';
import { adminSetPassword, createUser, generatePassword, setUserActive, setUserRoles, saveRole } from '@/server/team/service';
import { detectType, saveAttachment, getAttachmentMeta, signAttachmentUrl, verifyAttachmentSignature } from '@/server/files';
import { ctxOf, makeUser, PASSWORD, testDb } from './helpers';
import type { Db } from '@/server/db';
import { setSetting } from '@/server/settings';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

describe('TOTP (RFC 6238 vectors)', () => {
  // RFC 6238 appendix B uses the ASCII secret "12345678901234567890" (SHA-1, 8 digits). We emit 6 digits: last 6 of the same value.
  const secret = Buffer.from('12345678901234567890');
  const b32 = (b: Buffer) => {
    const A = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
    let bits = '';
    for (const x of b) bits += x.toString(2).padStart(8, '0');
    let out = '';
    for (let i = 0; i < bits.length; i += 5) out += A[parseInt(bits.slice(i, i + 5).padEnd(5, '0'), 2)];
    return out;
  };
  it.each([
    [59, '287082'],
    [1111111109, '081804'],
    [1111111111, '050471'],
    [1234567890, '005924'],
    [2000000000, '279037'],
  ])('T=%i → %s', (t, code) => {
    expect(totp(b32(secret), t * 1000)).toBe(code);
  });
  it('verifies within ±1 step only, and rejects garbage', () => {
    const s = generateTotpSecret();
    const now = Date.UTC(2026, 0, 1, 12, 0, 0);
    expect(verifyTotp(s, totp(s, now), now)).toBe(true);
    expect(verifyTotp(s, totp(s, now - 30_000), now)).toBe(true);
    expect(verifyTotp(s, totp(s, now - 120_000), now)).toBe(false);
    expect(verifyTotp(s, '12345', now)).toBe(false);
    expect(verifyTotp(s, 'abcdef', now)).toBe(false);
    expect(base32Decode(s).length).toBeGreaterThanOrEqual(20);
  });
});

describe('crypto & identifiers', () => {
  it('tracking token is deterministic, 128-bit, Crockford, and only its hash needs storing', () => {
    const t1 = deriveTrackingToken('11111111-1111-1111-1111-111111111111', 1);
    expect(t1).toBe(deriveTrackingToken('11111111-1111-1111-1111-111111111111', 1));
    expect(t1).not.toBe(deriveTrackingToken('11111111-1111-1111-1111-111111111111', 2));
    expect(t1).not.toBe(deriveTrackingToken('22222222-2222-2222-2222-222222222222', 1));
    expect(t1).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/);
    const shown = formatTrackingToken(t1);
    expect(trackingTokenHash(shown.toLowerCase().replace(/O/g, '0'))).toBe(trackingTokenHash(t1));
    expect(normalizeCode('ab-cd ef')).toBe('ABCDEF');
    expect(crockford32(Buffer.alloc(16, 255)).length).toBe(26);
  });
  it('scrypt passwords verify, differ per hash, and unknown hashes fail closed', async () => {
    const h1 = await hashPassword('Correct-horse-9');
    const h2 = await hashPassword('Correct-horse-9');
    expect(h1).not.toBe(h2);
    expect(await verifyPassword('Correct-horse-9', h1)).toBe(true);
    expect(await verifyPassword('wrong', h1)).toBe(false);
    expect(await verifyPassword('x', null)).toBe(false);
    expect(await verifyPassword('x', 'garbage')).toBe(false);
  });
  it('a password pasted from a chat or typed on an Arabic keyboard is still the same password', async () => {
    const h = await hashPassword('kmrt4827hwpa');
    for (const typed of ['kmrt4827hwpa ', '\u200Ekmrt4827hwpa\u200F', ' kmrt4827hwpa\n', '\u2066kmrt4827hwpa\u2069', 'kmrt٤٨٢٧hwpa', 'kmrt۴۸۲۷hwpa']) expect(await verifyPassword(typed, h), JSON.stringify(typed)).toBe(true);
    for (const wrong of ['Kmrt4827hwpa', 'kmrt4827 hwpa', 'kmrt4827hwp', '', ' ']) expect(await verifyPassword(wrong, h), JSON.stringify(wrong)).toBe(false);
    expect(await verifyPassword('hala 2026!', await hashPassword(' hala ٢٠٢٦! '))).toBe(true);
  });
  it('temporary passwords have no look-alike letters or signs, and always letters with digits', () => {
    const many = Array.from({ length: 3000 }, () => generatePassword());
    for (const p of many) expect(p).toMatch(/^(?=.*[a-z])(?=.*\d)[a-hjkmnp-z2-9]{12}$/);
    expect(new Set(many).size).toBe(3000);
    expect(generatePassword(20)).toHaveLength(20);
  });
  it('AES-GCM secrets round-trip, are purpose-bound and tamper-evident', () => {
    const blob = encryptSecret('my-totp-secret', 'totp');
    expect(decryptSecret(blob, 'totp')).toBe('my-totp-secret');
    expect(() => decryptSecret(blob, 'other')).toThrow();
    expect(() => decryptSecret(blob.slice(0, -2) + 'AA', 'totp')).toThrow();
  });
  it('normalises phone numbers to one canonical E.164 form', () => {
    expect(normalizePhone('0944 123 456', 'SY')).toBe('+963944123456');
    expect(normalizePhone('+963 944-123-456')).toBe('+963944123456');
    expect(normalizePhone('00963944123456')).toBe('+963944123456');
    expect(normalizePhone('0501234567', 'AE')).toBe('+971501234567');
    expect(waDigits('+963944123456')).toBe('963944123456');
    expect(normalizePhone('abc')).toBeNull();
    expect(normalizePhone('123')).toBeNull();
    expect(() => requirePhone('abc')).toThrow();
  });
});

describe('sessions, lockout, 2FA, resets', () => {
  let db: Db;
  beforeAll(async () => {
    db = await testDb();
    await makeUser(db, 'sam', ['sales']);
    await makeUser(db, 'boss', ['admin']);
  });
  afterAll(async () => db.close());
  const anon = () => makeCtx(db, null, { ip: '10.0.0.1', userAgent: 'vitest' });

  it('logs in, authenticates by token, and logout revokes the session', async () => {
    const r = await login(anon(), { username: 'Sam', password: PASSWORD });
    expect(r.token.length).toBeGreaterThan(30);
    const stored = (await db.query('SELECT token_hash FROM sessions')).rows.map((x) => x.token_hash);
    expect(stored).not.toContain(r.token); // only a hash is stored
    const a = await authenticate(db, r.token);
    expect(a?.actor.username).toBe('sam');
    expect(a?.actor.permissions.has('orders.create')).toBe(true);
    expect(a?.actor.permissions.has('settings.manage')).toBe(false);
    await logout(db, r.token);
    expect(await authenticate(db, r.token)).toBeNull();
    expect(await authenticate(db, 'nope')).toBeNull();
    expect(await authenticate(db, undefined)).toBeNull();
  });

  it('does not reveal whether the username exists and logs every failure', async () => {
    const e1 = await login(anon(), { username: 'ghost', password: 'x' }).catch((e) => e);
    const e2 = await login(anon(), { username: 'sam', password: 'wrong' }).catch((e) => e);
    expect(e1.code).toBe('INVALID_CREDENTIALS');
    expect(e2.code).toBe('INVALID_CREDENTIALS');
    expect(e1.message).toBe(e2.message);
    const n = (await db.query("SELECT count(*)::int AS n FROM login_events WHERE success = false")).rows[0].n;
    expect(n).toBeGreaterThanOrEqual(2);
  });

  it('locks the account after repeated failures, even for the right password, then recovers after the lock', async () => {
    await makeUser(db, 'lockme', ['sales']);
    let now = new Date('2026-03-01T10:00:00Z');
    const ctx = () => makeCtx(db, null, { ip: '10.0.0.2', now: () => now });
    for (let i = 0; i < 5; i++) await login(ctx(), { username: 'lockme', password: 'bad' }).catch(() => null);
    const locked = await login(ctx(), { username: 'lockme', password: PASSWORD }).catch((e) => e);
    expect(locked.code).toBe('ACCOUNT_LOCKED');
    now = new Date('2026-03-01T11:00:00Z');
    await expect(login(ctx(), { username: 'lockme', password: PASSWORD })).resolves.toMatchObject({ user: { username: 'lockme' } });
  });

  it('disabled users cannot log in and existing sessions die immediately', async () => {
    const uid = await makeUser(db, 'fired', ['sales']);
    const r = await login(anon(), { username: 'fired', password: PASSWORD });
    expect(await authenticate(db, r.token)).not.toBeNull();
    const admin = await ctxOf(db, (await db.query("SELECT id FROM users WHERE username='boss'")).rows[0].id);
    await setUserActive(admin, uid, false, 'left the company');
    expect(await authenticate(db, r.token)).toBeNull();
    await expect(login(anon(), { username: 'fired', password: PASSWORD })).rejects.toMatchObject({ code: 'ACCOUNT_DISABLED' });
  });

  it('2FA: enrolment, session upgrade, recovery code is single-use', async () => {
    const uid = await makeUser(db, 'twofa', ['sales']);
    const l = await login(anon(), { username: 'twofa', password: PASSWORD });
    expect(l.mfaRequired).toBe(false);
    const ctx = await ctxOf(db, uid);
    const enr = await beginTotpEnrollment(ctx);
    const done = await confirmTotpEnrollment({ ...ctx, now: () => new Date() }, l.token, totp(enr.secret, Date.now()));
    expect(done.recoveryCodes).toHaveLength(10);
    // new login now requires the second factor
    const l2 = await login(anon(), { username: 'twofa', password: PASSWORD });
    expect(l2.mfaRequired).toBe(true);
    const a = await authenticate(db, l2.token);
    expect(a?.actor.mfaVerified).toBe(false);
    await expect(verifySessionMfa({ ...ctx, actor: a!.actor }, l2.token, '000000')).rejects.toMatchObject({ code: 'INVALID_CODE' });
    await verifySessionMfa({ ...ctx, actor: a!.actor }, l2.token, done.recoveryCodes[0]);
    expect((await authenticate(db, l2.token))?.actor.mfaVerified).toBe(true);
    const l3 = await login(anon(), { username: 'twofa', password: PASSWORD });
    const a3 = await authenticate(db, l3.token);
    await expect(verifySessionMfa({ ...ctx, actor: a3!.actor }, l3.token, done.recoveryCodes[0])).rejects.toMatchObject({ code: 'INVALID_CODE' });
    await verifySessionMfa({ ...ctx, actor: a3!.actor }, l3.token, totp(enr.secret, Date.now()));
  });

  it('admin role requires 2FA by policy', async () => {
    const l = await login(anon(), { username: 'boss', password: PASSWORD });
    expect(l.mfaRequired).toBe(true);
    const a = await authenticate(db, l.token);
    expect(a?.mfaRequired).toBe(true);
    expect(a?.actor.mfaVerified).toBe(false);
  });

  it('password reset link is single-use, expires, enforces policy and kills old sessions', async () => {
    const uid = await makeUser(db, 'forgetful', ['sales']);
    const admin = await ctxOf(db, (await db.query("SELECT id FROM users WHERE username='boss'")).rows[0].id);
    const old = await login(anon(), { username: 'forgetful', password: PASSWORD });
    const link = await createPasswordResetLink(admin, uid);
    await expect(consumePasswordReset(db, { token: link.token, password: 'short1' })).rejects.toMatchObject({ code: 'WEAK_PASSWORD' });
    await consumePasswordReset(db, { token: link.token, password: 'Brand-new-pass-77' });
    await expect(consumePasswordReset(db, { token: link.token, password: 'Another-pass-88' })).rejects.toMatchObject({ code: 'INVALID_RESET' });
    expect(await authenticate(db, old.token)).toBeNull();
    await expect(login(anon(), { username: 'forgetful', password: 'Brand-new-pass-77' })).resolves.toBeTruthy();
    const link2 = await createPasswordResetLink(admin, uid);
    await expect(consumePasswordReset(db, { token: link2.token, password: 'Valid-pass-9999' }, new Date(Date.now() + 2 * 3600_000))).rejects.toMatchObject({ code: 'INVALID_RESET' });
  });

  it('change own password needs the current one and keeps only the current session', async () => {
    const uid = await makeUser(db, 'changer', ['sales']);
    const a = await login(anon(), { username: 'changer', password: PASSWORD });
    const b = await login(anon(), { username: 'changer', password: PASSWORD });
    const ctx = await ctxOf(db, uid);
    await expect(changeOwnPassword(ctx, a.token, { current: 'wrong', next: 'Whatever-pass-11' })).rejects.toMatchObject({ code: 'INVALID_CREDENTIALS' });
    await changeOwnPassword(ctx, a.token, { current: PASSWORD, next: 'Whatever-pass-11' });
    expect(await authenticate(db, a.token)).not.toBeNull();
    expect(await authenticate(db, b.token)).toBeNull();
  });

  it('team: temporary passwords are random, one-time, and nobody can grant what they do not hold', async () => {
    const admin = await ctxOf(db, (await db.query("SELECT id FROM users WHERE username='boss'")).rows[0].id);
    const u1 = await createUser(admin, { username: 'newbie', fullName: 'New', roleKeys: ['sales'] });
    const u2 = await createUser(admin, { username: 'newbie2', fullName: 'New2', roleKeys: ['sales'] });
    expect(u1.temporaryPassword).toBeTruthy();
    expect(u1.temporaryPassword).not.toBe(u2.temporaryPassword);
    const stored = (await db.query("SELECT password_hash, must_change_password FROM users WHERE username='newbie'")).rows[0];
    expect(stored.password_hash).not.toContain(u1.temporaryPassword!);
    expect(stored.must_change_password).toBe(true);
    // a new temporary password works at once, also as a chat pastes it; the one before it no longer does
    const again = await adminSetPassword(admin, u1.id);
    await expect(login(makeCtx(db, null), { username: 'newbie', password: u1.temporaryPassword! })).rejects.toMatchObject({ code: 'INVALID_CREDENTIALS' });
    expect((await login(makeCtx(db, null), { username: 'Newbie ', password: `${again.temporaryPassword} ` })).mustChangePassword).toBe(true);
    // a longer minimum length in the settings is met too
    await setSetting(admin, 'security.password_min_length', 16);
    expect((await adminSetPassword(admin, u1.id)).temporaryPassword).toHaveLength(16);
    await setSetting(admin, 'security.password_min_length', 10);
    // a team manager without accountant permissions cannot hand out the accountant role
    const mgrId = await makeUser(db, 'mgr', ['sales'], { permissions: ['team.manage', 'roles.manage'] });
    const mgr = await ctxOf(db, mgrId);
    await expect(createUser(mgr, { username: 'sneaky', fullName: 'S', roleKeys: ['accountant'] })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(saveRole(mgr, { key: 'custom', name: 'x', permissions: ['payments.approve'] })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(setUserRoles(mgr, u1.id, ['admin'])).rejects.toMatchObject({ code: 'FORBIDDEN' });
    // never leave the system without an admin
    const bossId = (await db.query("SELECT id FROM users WHERE username='boss'")).rows[0].id;
    await expect(setUserActive(admin, bossId, false)).rejects.toMatchObject({ code: 'SELF_DISABLE' });
    await expect(setUserRoles(admin, bossId, ['sales'])).rejects.toMatchObject({ code: 'LAST_ADMIN' });
  });

  it('settings are editable at runtime and validated', async () => {
    const admin = await ctxOf(db, (await db.query("SELECT id FROM users WHERE username='boss'")).rows[0].id);
    await setSetting(admin, 'security.max_failed_logins', 3, 'tighten');
    await expect(setSetting(admin, 'security.max_failed_logins', 'abc')).rejects.toMatchObject({ code: 'INVALID_SETTING' });
    await expect(setSetting(admin, 'no.such.key', 1)).rejects.toMatchObject({ code: 'UNKNOWN_SETTING' });
    const sales = await ctxOf(db, (await db.query("SELECT id FROM users WHERE username='sam'")).rows[0].id);
    await expect(setSetting(sales, 'security.max_failed_logins', 99)).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });
});

describe('private files', () => {
  let db: Db;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ams-files-'));
  beforeAll(async () => {
    process.env.STORAGE_DIR = dir;
    db = await testDb();
  });
  afterAll(async () => {
    await db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(32)]);

  it('detects types by magic bytes, never by name', () => {
    expect(detectType(png)?.mime).toBe('image/png');
    expect(detectType(Buffer.from('%PDF-1.7 ...'))?.mime).toBe('application/pdf');
    expect(detectType(Buffer.from('<?php echo 1;'))).toBeNull();
    expect(detectType(Buffer.from('<svg onload=alert(1)>'))).toBeNull();
  });

  it('rejects disguised/oversized files, hides others\' files, and signs URLs with expiry', async () => {
    const a = await ctxOf(db, await makeUser(db, 'up1', ['sales']));
    const b = await ctxOf(db, await makeUser(db, 'up2', ['warehouse']));
    await expect(saveAttachment(a, { name: 'x.png', data: Buffer.from('<script>alert(1)</script>') })).rejects.toMatchObject({ code: 'UNSUPPORTED_FILE' });
    await expect(saveAttachment(a, { name: 'big.png', data: png, maxBytes: 10 })).rejects.toMatchObject({ code: 'FILE_TOO_LARGE' });
    // a link to a record the uploader cannot see is refused (not even a malformed id is accepted)
    await expect(saveAttachment(a, { name: 'r.png', data: png, entityType: 'payments', entityId: 'x' })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(saveAttachment(a, { name: 'r.png', data: png, entityType: 'payments' })).rejects.toMatchObject({ code: 'ENTITY_INCOMPLETE' });
    const f = await saveAttachment(a, { name: '../../etc/passwd.png', data: png, kind: 'receipt' });
    expect(f.name).not.toContain('/');
    expect(fs.readdirSync(dir, { recursive: true }).join()).not.toContain('passwd');
    await expect(getAttachmentMeta(a, f.id)).resolves.toBeTruthy();
    await expect(getAttachmentMeta(b, f.id)).rejects.toMatchObject({ code: 'NOT_FOUND' }); // an unattached file belongs to its uploader alone
    const url = signAttachmentUrl(f.id, 60, 1_000_000);
    const q = new URL(url, 'http://x').searchParams;
    expect(verifyAttachmentSignature(f.id, q.get('exp'), q.get('sig'), 1_000_000)).toBe(true);
    expect(verifyAttachmentSignature(f.id, q.get('exp'), q.get('sig'), 1_000_000 + 61_000)).toBe(false);
    expect(verifyAttachmentSignature('other-id', q.get('exp'), q.get('sig'), 1_000_000)).toBe(false);
    expect(verifyAttachmentSignature(f.id, q.get('exp'), 'bad', 1_000_000)).toBe(false);
  });
});
