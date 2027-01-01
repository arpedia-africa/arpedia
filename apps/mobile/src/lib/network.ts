import { AppState } from 'react-native';
import NetInfo from '@react-native-community/netinfo';
import { create } from 'zustand';
import { LATE_MS, QUICK_MS, SLOW_SHOW_MS, addLate, netNotice, showSlow, type Late } from '@arpedia/core';

// What the banner over every screen says about the reader's internet (spec 00, item 12).
const useNet = create(() => ({ connected: true, noInternet: false, slow: false }));

/** The notice to show now, or null when the internet is fine. */
export const useNetNotice = () => useNet(netNotice);

/** A phone moving between Wi-Fi and data says "no internet" for a moment: wait this long first. */
const SETTLE_MS = 3_000;

let late: Late = [];
/** Since when the phone has said that nothing gets through; null while it says things do. */
let unreachableSince: number | null = null;
let lastShown: number | null = null;
let hide: ReturnType<typeof setTimeout> | undefined;
let settle: ReturnType<typeof setTimeout> | undefined;
// Requests and timers stand still while the app is in the background, so that time isn't slowness.
let awakeSince = 0;

AppState.addEventListener('change', (st) => {
  if (st === 'active') awakeSince = Date.now();
});

const stopSettle = () => {
  clearTimeout(settle);
  settle = undefined;
};

NetInfo.addEventListener((st) => {
  if (st.isConnected === false) {
    stopSettle();
    clearTimeout(hide);
    unreachableSince = null;
    late = [];
    lastShown = null;
    useNet.setState({ connected: false, noInternet: false, slow: false });
    return;
  }
  useNet.setState({ connected: true });
  if (st.isInternetReachable) {
    stopSettle();
    unreachableSince = null;
    useNet.setState({ noInternet: false });
  } else if (st.isInternetReachable === false && unreachableSince === null) {
    unreachableSince = Date.now();
    late = [];
    lastShown = null;
    settle = setTimeout(() => {
      settle = undefined;
      useNet.setState({ noInternet: true });
    }, SETTLE_MS);
  }
  // Null: the phone is still checking, so what it said before stands.
});

function onLate(what: string) {
  const { connected, noInternet } = useNet.getState();
  // Already known to be worse than slow.
  if (!connected || noInternet || settle) return;
  const now = Date.now();
  late = addLate(late, what, now);
  if (!showSlow(late, now, lastShown)) return;
  lastShown = now;
  useNet.setState({ slow: true });
  clearTimeout(hide);
  hide = setTimeout(() => useNet.setState({ slow: false }), SLOW_SHOW_MS);
}

function onQuick(started: number) {
  // A slow notice already showing stays its full time: one that flashes can't be read.
  late = [];
  // Asked after the phone said "no internet" and answered: the phone is wrong (some VPNs). An answer
  // to an earlier request was only already on its way.
  if (unreachableSince === null || started < unreachableSince) return;
  stopSettle();
  useNet.setState({ noInternet: false });
}

/** Which request this is, without its question: a retry of one slow request isn't a second one. */
const nameOf = (input: RequestInfo | URL) =>
  (typeof input === 'string' ? input : 'url' in input ? input.url : String(input)).split('?')[0]!;

/**
 * `fetch` that also tells the banner how the internet is doing. For small requests only: a book,
 * a photo or an upload takes long on a good connection too.
 */
export const timedFetch: typeof fetch = async (input, init) => {
  const started = Date.now();
  let counted = false;
  const timer = setTimeout(() => {
    if (awakeSince > started || AppState.currentState !== 'active') return;
    counted = true;
    onLate(nameOf(input));
  }, LATE_MS);
  try {
    const res = await fetch(input, init);
    if (Date.now() - started < QUICK_MS) onQuick(started);
    return res;
  } catch (e) {
    // Stopped by the app itself (the reader left the screen): says nothing about the internet.
    if (!counted && !init?.signal?.aborted && awakeSince <= started && AppState.currentState === 'active')
      onLate(nameOf(input));
    throw e;
  } finally {
    clearTimeout(timer);
  }
};
