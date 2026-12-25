import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Db } from '@/server/db';
import { verifyPassword } from '@/server/crypto';
import { prepareProduction } from '@/server/ops/bootstrap';
import { testDb } from './helpers';

/** First start of the real system on a host without a command line. */
let db: Db;
const APP_URL = 'https://ams.example.com';
const admin = { ADMIN_BOOTSTRAP_USERNAME: 'Owner1', ADMIN_BOOTSTRAP_NAME: 'المدير', ADMIN_BOOTSTRAP_PASSWORD: 'Quite-Long-9341-pass' };
const users = async () => (await db.query<{ username: string; full_name: string; must_change_password: boolean; password_hash: string }>('SELECT username, full_name, must_change_password, password_hash FROM users ORDER BY username')).rows;

beforeAll(async () => {
  db = await testDb();
}, 120_000);
afterAll(() => db.close());

describe('first start of a real installation', () => {
  it('refuses demo data and an address without https', async () => {
    await expect(prepareProduction(db, { APP_URL, DEMO_PASSWORD: 'x' })).rejects.toThrow('DEMO_PASSWORD');
    await expect(prepareProduction(db, { APP_URL: 'http://ams.example.com' })).rejects.toThrow('https://');
    await expect(prepareProduction(db, {})).rejects.toThrow('APP_URL');
  });

  it('starts without an administrator when none is given, with no orders and no accounts invented', async () => {
    expect(await prepareProduction(db, { APP_URL })).toEqual({ admin: 'missing' });
    expect(await users()).toEqual([]);
    expect((await db.query('SELECT 1 FROM orders')).rowCount).toBe(0);
  });

  it('refuses a weak password', async () => {
    await expect(prepareProduction(db, { APP_URL, ...admin, ADMIN_BOOTSTRAP_PASSWORD: '123' })).rejects.toThrow();
    expect(await users()).toEqual([]);
  });

  it('creates the first administrator once; later starts never change the account', async () => {
    expect(await prepareProduction(db, { APP_URL, ...admin })).toEqual({ admin: 'created' });
    const [u] = await users();
    expect(u).toMatchObject({ username: 'owner1', full_name: 'المدير', must_change_password: true });
    expect(await verifyPassword(admin.ADMIN_BOOTSTRAP_PASSWORD, u.password_hash)).toBe(true);
    expect(await prepareProduction(db, { APP_URL, ...admin, ADMIN_BOOTSTRAP_USERNAME: 'other', ADMIN_BOOTSTRAP_PASSWORD: 'Another-Long-771-pass' })).toEqual({ admin: 'exists' });
    expect(await users()).toEqual([u]);
  });
});
