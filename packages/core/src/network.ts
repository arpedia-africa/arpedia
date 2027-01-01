// Is the reader's internet slow? Judged by how long the app's own small requests take, not by the
// kind of signal: a phone can show 4G and carry nothing, and 3G can be fine.

/** A small request still without an answer after this long is late. */
export const LATE_MS = 5_000;
/** An answer within this time means the internet is fine again. */
export const QUICK_MS = 2_000;
/** Late requests count together for this long. */
export const LATE_WINDOW_MS = 30_000;
/**
 * One late request may be our server's fault; this many different ones
 * with no quick answer between them is the internet.
 */
export const LATE_COUNT = 2;
/** The notice sits over the top of the screen, so it leaves by itself, and stays away for a while. */
export const SLOW_SHOW_MS = 8_000;
export const SLOW_AGAIN_MS = 3 * 60_000;

/** The requests that were late recently. A quick answer empties it. */
export type Late = readonly { what: string; at: number }[];

const recent = (late: Late, now: number) => late.filter((l) => now - l.at < LATE_WINDOW_MS);

/** The same request again (a retry) replaces its earlier entry: it may be one slow answer of ours. */
export const addLate = (late: Late, what: string, now: number): Late => [
  ...recent(late, now).filter((l) => l.what !== what),
  { what, at: now },
];

/** Whether to show the slow notice now, given when it was last shown (null: not yet). */
export const showSlow = (late: Late, now: number, lastShown: number | null): boolean =>
  recent(late, now).length >= LATE_COUNT && (lastShown === null || now - lastShown >= SLOW_AGAIN_MS);

export type NetNotice = 'offline' | 'no_internet' | 'slow';

/** The one notice to show, worst first. */
export function netNotice(n: { connected: boolean; noInternet: boolean; slow: boolean }): NetNotice | null {
  if (!n.connected) return 'offline';
  if (n.noInternet) return 'no_internet';
  return n.slow ? 'slow' : null;
}

export const NET_TEXT: Record<NetNotice, string> = {
  offline: "You're offline. Books on your phone still open.",
  no_internet: 'No internet right now. Check your data or Wi-Fi.',
  slow: 'Slow internet. Books on your phone still open.',
};
