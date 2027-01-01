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
let lastShown: number | null = null;
let hide: ReturnType<typeof setTimeout> | undefined;
let settle: ReturnType<typeof setTimeout> | undefined;
// Requests and timers stand still while the app is in the background, so that time isn't slowness.
let awakeSince = 0;

AppState.addEventListener('change', (st) => {
  if (st === 'active') awakeSince = Date.now();
});

NetInfo.addEventListener((st) => {
  const connected = st.isConnected !== false;
  clearTimeout(settle);
  if (!connected) {
    late = [];
    clearTimeout(hide);
    useNet.setState({ connected, noInternet: false, slow: false });
  } else if (st.isInternetReachable === false) {
    useNet.setState({ connected });
    settle = setTimeout(() => useNet.setState({ noInternet: true }), SETTLE_MS);
  } else {
    useNet.setState({ connected, noInternet: false });
  }
});

function onLate() {
  if (!useNet.getState().connected) return;
  const now = Date.now();
  late = addLate(late, now);
  if (!showSlow(late, now, lastShown)) return;
  lastShown = now;
  useNet.setState({ slow: true });
  clearTimeout(hide);
  hide = setTimeout(() => useNet.setState({ slow: false }), SLOW_SHOW_MS);
}

// A slow notice already showing stays its full time: one that flashes can't be read.
function onQuick() {
  late = [];
  clearTimeout(settle);
  useNet.setState({ noInternet: false });
}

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
    onLate();
  }, LATE_MS);
  try {
    const res = await fetch(input, init);
    if (Date.now() - started < QUICK_MS) onQuick();
    return res;
  } catch (e) {
    // Stopped by the app itself (the reader left the screen): says nothing about the internet.
    if (!counted && !init?.signal?.aborted && awakeSince <= started && AppState.currentState === 'active')
      onLate();
    throw e;
  } finally {
    clearTimeout(timer);
  }
};
