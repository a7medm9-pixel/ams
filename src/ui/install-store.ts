/**
 * Putting the staff system on the phone's home screen (its icon opens /app directly; see public/staff.webmanifest).
 * Android browsers offer a real install prompt through `beforeinstallprompt`; on an iPhone only the person can add the icon, from the
 * share menu, so the steps are shown instead. The event can come before any screen is ready, so it is caught when this file loads
 * (the root layout imports it).
 */
export type InstallWay = 'prompt' | 'android' | 'ios' | 'desktop';
export interface InstallState {
  /** how this device can install; null = it is already running as the app */
  way: InstallWay | null;
  /** show the reminder at the top of the page (phones only, until installed or put off) */
  remind: boolean;
}
interface PromptEvent extends Event {
  prompt(): Promise<void>;
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>;
}

const KEY_LATER = 'ams.install.later';
const KEY_DONE = 'ams.install.done';
const LATER_MS = 3 * 86400_000;
const NONE: InstallState = { way: null, remind: false };

let event: { e: PromptEvent; manifest: string } | null = null;
let state: InstallState = NONE;
const subs = new Set<() => void>();

const read = (k: string) => {
  try {
    return localStorage.getItem(k);
  } catch {
    return null;
  }
};
const write = (k: string, v: string | null) => {
  try {
    if (v === null) localStorage.removeItem(k);
    else localStorage.setItem(k, v);
  } catch {
    /* storage unavailable: the reminder simply comes back */
  }
};
const manifest = () => document.querySelector<HTMLLinkElement>('link[rel="manifest"]')?.href ?? '';

function compute(): InstallState {
  const nav = navigator as Navigator & { standalone?: boolean };
  if (window.matchMedia('(display-mode: standalone)').matches || nav.standalone) return NONE;
  const ios = /iPhone|iPad|iPod/.test(nav.userAgent) || (nav.platform === 'MacIntel' && nav.maxTouchPoints > 1);
  const android = /Android/.test(nav.userAgent);
  // the prompt belongs to the page's manifest at that moment: one caught on the customers' pages would install the customers' app
  const way: InstallWay = event && event.manifest === manifest() ? 'prompt' : ios ? 'ios' : android ? 'android' : 'desktop';
  const later = Number(read(KEY_LATER) ?? 0);
  return { way, remind: (ios || android) && read(KEY_DONE) !== '1' && !(later > Date.now()) };
}

export function refreshInstall() {
  const next = compute();
  if (next.way === state.way && next.remind === state.remind) return;
  state = next;
  subs.forEach((f) => f());
}
export const installSnapshot = () => state;
export const installServerSnapshot = () => NONE;
export function subscribeInstall(f: () => void) {
  subs.add(f);
  return () => void subs.delete(f);
}

export function remindLater() {
  write(KEY_LATER, String(Date.now() + LATER_MS));
  refreshInstall();
}
export function markInstalled() {
  write(KEY_DONE, '1');
  refreshInstall();
}
/** Opens the browser's own install question. False when there is none to open (show the steps instead). */
export async function promptInstall(): Promise<boolean> {
  if (!event || event.manifest !== manifest()) return false;
  const { e } = event;
  event = null; // the browser allows each prompt once
  await e.prompt();
  const { outcome } = await e.userChoice;
  if (outcome === 'accepted') markInstalled();
  else remindLater();
  refreshInstall();
  return true;
}

if (typeof window !== 'undefined') {
  window.addEventListener('beforeinstallprompt', (e) => {
    // on the staff pages our own reminder replaces the browser's; the customers' pages keep the browser's behaviour
    if (/^\/(app|login)(\/|$)/.test(location.pathname)) e.preventDefault();
    event = { e: e as PromptEvent, manifest: manifest() };
    write(KEY_DONE, null); // offered again = not installed (any more)
    refreshInstall();
  });
  window.addEventListener('appinstalled', () => {
    event = null;
    markInstalled();
  });
}
