import { loadEnvConfig } from '@next/env';

/**
 * Command-line scripts (migrate, seed, admin:create, worker, backup, restore) run outside Next.js, so they must load
 * the same `.env*` files that `next dev` / `next start` load — otherwise a script would fall back to the insecure dev
 * APP_SECRET (tracking links and 2FA secrets it creates would not match the web server) or to PGlite instead of the
 * DATABASE_URL in `.env.local`.
 *
 * Same loader and precedence as Next.js: real environment variables win, then `.env.<mode>.local`, `.env.local`
 * (skipped when NODE_ENV=test), `.env.<mode>`, `.env`. Import this module FIRST in every script.
 */
const dev = process.env.NODE_ENV !== 'production';
loadEnvConfig(process.cwd(), dev, { info: () => {}, error: console.error });
