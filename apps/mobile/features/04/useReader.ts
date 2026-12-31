// The native half of the reader (flow 04 A, B, I, K): opens the book in the bundle, answers its
// file requests with decrypted bytes, holds and charges forward moves at gates, keeps the place.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AppState, Platform, Vibration } from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import * as Crypto from 'expo-crypto';
import * as Device from 'expo-device';
import { onlineManager, useQueryClient } from '@tanstack/react-query';
import {
  chargeKey,
  confirmCharge,
  newerPlace,
  pagesTurned,
  PAYG_OFF_COPY,
  pendingCharges,
  type ChapterAccess,
  type PendingStore,
} from '@arpedia/core';
import {
  BRIDGE_VERSION,
  parseFromWeb,
  type DrawAnnotation,
  type GateRoom,
  type HighlightColor,
  type NativeToWeb,
  type ReaderSettings,
  type RelocateDetail,
  type SelectionDetail,
  type Rect,
  type StartPosition,
  type WebToNative,
} from '@arpedia/reader';
import { supabase } from '@/lib/supabase';
import { currentUserId } from '@/lib/query';
import { captureError } from '@/lib/telemetry';
import { useOnline } from '../03/book';
import { rpcError } from '../03/UnlockSheet';
import { applyProgress } from '../05/library';
import { syncRoomProgress } from '../07/data';
import { flushProgress, sendProgress, sendSession } from './progressQueue';
import { b64, savedDeviceId } from './crypto';
import { BookFiles, type BookManifest } from './bookfiles';
import {
  loadPendingStore,
  readerKey,
  settingValue,
  toSettings,
  useReaderState,
  type ReaderState,
} from './state';
import { useTrack } from './analytics';
import { takeOpening } from './prefetch';
import { deviceId, unreachable, WorkerError } from './worker';
import { flushAnnotations, queuedAnnotations, saveAnnotations, type AnnotationRow } from './annotationQueue';
import { useAskPush } from '../15/push';

export type ReaderPhase = 'loading' | 'ready' | 'error' | 'offline' | 'slow' | 'expired';

export interface UnlockedToast {
  chapter_uid: string;
  ord: number;
  spent: number;
  ledger_id: number | null;
  undo_until: number;
}

export interface Annotation {
  id: string;
  client_id: string;
  kind: 'highlight' | 'note' | 'bookmark';
  color: HighlightColor;
  cfi_range: string;
  chapter_uid: string | null;
  start_para_id: string | null;
  quote: string | null;
  note_text: string | null;
  visibility: 'private' | 'club';
  /** The durable anchor (rule 41); missing on rows made before it was stored. */
  revision_id?: string | null;
  start_char?: number;
  end_para_id?: string | null;
  end_char?: number;
  shared_group_id?: string | null;
  /** Re-anchored to the paragraph start after an update (rule 44). */
  moved?: boolean;
  deleted?: boolean;
  updated_at?: string;
}

const PROGRESS_EVERY = 10_000;
const IDLE_MS = 60_000;
/** Worker answers that close a book opened from the phone. */
const CLOSED = new Set(['bad_device', 'not_available', 'not_found']);
const SESSION_EVERY = 60_000;

interface Session {
  id: string;
  started: number;
  active: number;
  tick: number;
  /** Standard pages read forward, and the percent the last move ended on. */
  pages: number;
  from: number | null;
  /** Read without a connection (flow 15 rule 27). */
  offline: boolean;
}
const newSession = (now: number, from: number | null): Session => ({
  id: Crypto.randomUUID(),
  started: now,
  active: 0,
  tick: now,
  pages: 0,
  from,
  offline: !onlineManager.isOnline(),
});

/** The newest position on this phone (rule 66), kept per book. */
interface LocalPosition {
  revision_id: string;
  cfi: string;
  para_id: string | null;
  offset: number;
  /** Missing on places saved before rule 11's chapter fallback. */
  chapter_uid?: string | null;
  percent: number;
  at: number;
}
const posKey = (bookId: string) => `reader.pos.${bookId}`;

/** Another device is more than 5% ahead (rule 67): offered as "Continue from n%?". */
export interface ElsewhereOffer {
  percent: number;
  device: string | null;
  start: { cfi: string } | { para_id: string; offset: number };
}

export interface SearchHit {
  cfi: string;
  excerpt: string;
  chapter_uid: string | null;
}

/** Access as the bundle should see it: `unlocked` only with the key here and a valid licence (rule 7). */
function accessMap(
  state: ReaderState,
  files: BookFiles | null,
  licenceOk: boolean,
): Record<string, ChapterAccess> {
  const out: Record<string, ChapterAccess> = {};
  for (const c of state.chapters) {
    let a = c.access;
    if (a === 'unlocked' && (!files?.hasKey(c.chapter_uid) || !licenceOk)) a = 'locked';
    out[c.chapter_uid] = a;
  }
  return out;
}

export function useReader(
  bookId: string,
  opts: {
    gateRoom: GateRoom;
    startCfi?: string;
    payGo?: boolean;
    source?: string;
    /** `paragraph_discussions` flag (flow 16 rule 27): off hides the passage markers. */
    discussions?: boolean;
  },
) {
  const qc = useQueryClient();
  const track = useTrack();
  const askPush = useAskPush();
  const openedAt = useRef(Date.now());
  const readyTracked = useRef(false);
  const q = useReaderState(bookId);
  const state = q.data;
  const [phase, setPhase] = useState<ReaderPhase>('loading');
  const [error, setError] = useState<string | null>(null);
  const [manifest, setManifest] = useState<BookManifest | null>(null);
  const [loc, setLoc] = useState<RelocateDetail | null>(null);
  const [selection, setSelection] = useState<SelectionDetail | null>(null);
  const [settings, setSettings] = useState<ReaderSettings>(() => toSettings(null));
  const [access, setAccess] = useState<Record<string, ChapterAccess>>({});
  const [toast, setToast] = useState<UnlockedToast | null>(null);
  const [charging, setCharging] = useState<string | null>(null);
  const [lowFor, setLowFor] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [annotations, setAnnotations] = useState<Annotation[]>([]);
  const [attempt, setAttempt] = useState(0);
  const previewOnly = useRef(false);
  /** Bumped to start the page again for another revision of the book. */
  const [pageKey, setPageKey] = useState(0);
  /** The place this opening used: when it was read and how far in. Null for a link to a passage. */
  const openedWith = useRef<{ at: number; percent: number } | null>(null);
  const firstCfi = useRef<string | null>(null);
  /** The server's saved place for this opening has been weighed against the one used. */
  const settledPlace = useRef(false);
  /** Notes changed here since the book opened: they win over the pull that is still on its way. */
  const touched = useRef(new Set<string>());
  const openedFrom = useRef<'phone' | 'network'>('network');
  /** When each step of this opening was done, in ms from the start (`reader_ready_ms`). */
  const steps = useRef<Record<string, number>>({});
  const step = (name: string) => {
    steps.current[`${name}_ms`] ??= Date.now() - openedAt.current;
  };
  const [elsewhere, setElsewhere] = useState<ElsewhereOffer | null>(null);
  const [search, setSearch] = useState<{
    query: string;
    items: SearchHit[];
    locked_left: boolean;
    done: boolean;
  } | null>(null);
  const localPos = useRef<LocalPosition | null>(null);
  const myDevice = useRef<string | null>(null);
  const lastActive = useRef(Date.now());

  const web = useRef<{ postMessage(s: string): void } | null>(null);
  const files = useRef<BookFiles | null>(null);
  const accessRef = useRef(access);
  accessRef.current = access;
  const pending = useRef<PendingStore | null>(null);
  const userId = useRef<string | null>(null);
  const opened = useRef(false);
  const ready = useRef(false);
  const lastSync = useRef(0);
  const syncTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const session = useRef<Session | null>(null);
  const lastChapter = useRef<string | null>(null);
  const gateRoom = useRef(opts.gateRoom);
  gateRoom.current = opts.gateRoom;
  const payGo = useRef(!!opts.payGo);
  payGo.current = !!opts.payGo;

  const send = useCallback((m: NativeToWeb & { reply_to?: string }) => {
    web.current?.postMessage(JSON.stringify({ v: BRIDGE_VERSION, ...m }));
  }, []);

  const revisionId = state?.revision.id;

  // ─── Notes, after the page is open (rule 43) ───────────────────────────────
  const annCursor = useRef<string | null>(null);
  const pullNotes = async (uid: string | null, live: () => boolean) => {
    // Offline writes go up first, so the pull already has them.
    if (uid) await flushAnnotations(uid).catch(() => 0);
    const { data } = await supabase.rpc('pull_annotations', { p_book: bookId });
    const d = data as { items?: Annotation[]; cursor?: string | null } | null;
    if (!d || !live()) return;
    annCursor.current = d.cursor ?? null;
    const pulled = (d.items ?? []).filter((a) => !a.deleted);
    const waiting = uid ? (await queuedAnnotations(uid)).filter((r) => r.book_id === bookId) : [];
    if (!live()) return;
    setAnnotations((cur) => {
      const mine = touched.current;
      const list = withQueued(pulled, waiting).filter((a) => !mine.has(a.client_id));
      // Made, changed or deleted here while the pull was on its way: this phone's version stands.
      const next = [...list, ...cur.filter((a) => mine.has(a.client_id))];
      send({
        type: 'annotations.set',
        payload: { list: next.map((a) => toDraw(a, revisionId)), replace: true },
      });
      return next;
    });
  };

  // ─── Prepare: device, files, keys, manifest ────────────────────────────────
  useEffect(() => {
    if (!state || !revisionId) return;
    if (files.current?.revisionId === revisionId) return;
    let live = true;
    // The page may still hold the book it opened before (an update arrived): start it again.
    if (opened.current) {
      opened.current = false;
      ready.current = false;
      setPageKey((n) => n + 1);
    }
    step('state');
    // Read was tapped a moment ago: the links and keys it asked for are this opening's.
    const f =
      takeOpening(bookId, revisionId) ??
      new BookFiles(bookId, revisionId, state.owns_book || state.is_author);
    files.current = f;
    (async () => {
      setPhase('loading');
      touched.current.clear();
      setSettings(toSettings(state.reader_settings));
      // What this phone already knows, read together. None of it waits for the network.
      const [charges, raw, device, uid, stored] = await Promise.all([
        pending.current ?? loadPendingStore(),
        AsyncStorage.getItem(posKey(bookId)).catch(() => null),
        savedDeviceId().catch(() => null),
        currentUserId(),
        f.loadStoredKeys(),
      ]);
      pending.current = charges;
      localPos.current = raw ? (JSON.parse(raw) as LocalPosition) : null;
      myDevice.current = device;
      userId.current = uid;
      // This phone's own unsent notes are drawn with the page; the rest follow behind it.
      const waiting = uid ? (await queuedAnnotations(uid)).filter((r) => r.book_id === bookId) : [];
      step('phone');
      // The chapters this opening can start in: where this phone was, and where the server says.
      const here = [localPos.current?.chapter_uid, state.position?.chapter_uid].filter((c) => c != null);
      const starts = state.chapters.filter((c) => here.includes(c.chapter_uid));
      if (!starts.length && state.chapters[0]) starts.push(state.chapters[0]);
      const show = (m: BookManifest, ok: boolean) => {
        if (!live) return;
        setManifest(m);
        setAccess(accessMap(state, f, ok));
        setAnnotations(withQueued([], waiting));
        setPhase('ready');
        void pullNotes(uid, () => live).catch(() => undefined);
      };

      // Opened here before, licence still running, every open chapter's key here: open from the
      // phone at once and check with the server behind it. Access rules are the same as offline.
      const complete = state.chapters.every((c) => c.access !== 'unlocked' || f.hasKey(c.chapter_uid));
      if (attempt === 0 && stored && complete && f.hasManifest() && (await f.licenceValid())) {
        openedFrom.current = 'phone';
        const m = await f.loadManifest();
        step('files');
        show(m, true);
        await f.open(starts.map((c) => c.chapter_uid)).all.catch((e) => {
          // Taken away (device removed, book withdrawn): closed, as when it is asked first.
          if (e instanceof WorkerError && CLOSED.has(e.code)) throw e;
        });
        return;
      }

      let fromStore = false;
      const asked = f.open(starts.map((c) => c.chapter_uid));
      // The files come as soon as their links are here, while the first keys are being unsealed.
      const early = asked.links.then(() => {
        step('links');
        const access = Object.fromEntries(state.chapters.map((c) => [c.ord, c.access]));
        void f.warmPackage();
        void f.warmOpening(
          starts.map((c) => c.ord),
          access,
        );
        return f.loadManifest();
      });
      early.catch(() => undefined); // asked again below
      try {
        await asked.first;
        step('keys');
        // Registered by the request when this phone had never opened a book.
        myDevice.current ??= await savedDeviceId().catch(() => null);
        asked.all.catch((e) => captureError(e, { book_id: bookId, revision_id: revisionId }));
      } catch (e) {
        // Offline, too slow, or maintenance (rule 26): a book on the phone opens from its stored keys.
        if (!unreachable(e) || !stored) throw e;
        fromStore = true;
      }
      const m = fromStore ? await f.loadManifest() : await early;
      step('files');
      const ok = await f.licenceValid();
      if (!live) return;
      if (!ok && f.licenceUntil() != null) track('license_expired_open_attempt');
      // Rule 71: an expired download asks for a connection; only the preview opens without one.
      if (!ok && fromStore && f.licenceUntil() != null && !previewOnly.current) {
        setPhase('expired');
        return;
      }
      show(m, ok);
    })().catch((e) => {
      if (!live) return;
      setError(String((e as Error)?.message ?? e));
      // Maintenance shows the maintenance screen over the reader (AppGate); here it waits like offline.
      const offline = unreachable(e);
      const slow = e instanceof WorkerError && e.code === 'slow';
      setPhase(slow ? 'slow' : offline ? 'offline' : 'error');
      if (!offline || slow)
        track('reader_error', { code: e instanceof WorkerError ? e.code : 'prepare_failed' });
      if (!offline)
        captureError(e, { book_id: bookId, revision_id: revisionId, bundle_version: BRIDGE_VERSION });
    });
    return () => {
      live = false;
    };
    // The revision decides the files; later state refreshes only update access (below).
  }, [bookId, revisionId, attempt]);

  // Access follows every state refresh (unlock elsewhere, refetch on focus: edge case "device A/B").
  useEffect(() => {
    if (!state || !files.current || phase !== 'ready') return;
    void files.current.licenceValid().then((ok) => {
      const next = accessMap(state, files.current, ok);
      const changed = Object.keys(next).some((k) => next[k] !== accessRef.current[k]);
      if (!changed) return;
      // Entitled chapters without a local key: fetch them, then redraw (States: Error).
      const missing = state.chapters
        .filter((c) => c.access === 'unlocked' && !files.current?.hasKey(c.chapter_uid))
        .map((c) => c.chapter_uid);
      const apply = () => {
        const a = accessMap(state, files.current, true);
        setAccess(a);
        send({
          type: 'access.update',
          payload: { access: a, reload_section: true, gate_room: gateRoom.current },
        });
      };
      if (missing.length) void files.current!.refreshKeys(missing).then(apply, () => apply());
      else apply();
    });
  }, [state, phase, send]);

  // ─── Another device's changes (rule 43): deltas since the cursor when the app comes back ──
  useEffect(() => {
    if (phase !== 'ready') return;
    const pull = async () => {
      if (!onlineManager.isOnline()) return;
      const { data, error: e } = await supabase.rpc('pull_annotations', {
        p_book: bookId,
        p_since: annCursor.current ?? undefined,
      });
      if (e || !data) return;
      const d = data as { items?: Annotation[]; cursor?: string | null };
      const items = d.items ?? [];
      if (!items.length) return;
      if (d.cursor) annCursor.current = d.cursor;
      setAnnotations((cur) => {
        const byId = new Map(cur.map((a) => [a.client_id, a]));
        // Tombstones remove; newer rows replace (last write wins, as on the server).
        for (const a of items) {
          if (a.deleted) byId.delete(a.client_id);
          else byId.set(a.client_id, a);
        }
        const next = [...byId.values()];
        send({
          type: 'annotations.set',
          payload: {
            list: next.map((a) => toDraw(a, revisionId)),
            replace: true,
          },
        });
        return next;
      });
    };
    const sub = AppState.addEventListener('change', (st) => st === 'active' && void pull());
    return () => sub.remove();
  }, [phase, bookId, send, revisionId]);

  // ─── Open the book once the bundle is ready and the files are prepared ─────
  const drawList = useMemo<DrawAnnotation[]>(
    () => annotations.map((a) => toDraw(a, revisionId)),
    [annotations, revisionId],
  );

  const openBook = useCallback(() => {
    if (phase !== 'ready' || !ready.current || !manifest || !state || opened.current) return;
    opened.current = true;
    const p = state.position;
    // Each place carries its fallbacks (rule 11): the CFI on the same revision, then the paragraph,
    // then the saved chapter's start.
    const server: StartPosition = p
      ? {
          ...(p.revision_id === state.revision.id && p.cfi ? { cfi: p.cfi } : null),
          ...(p.para_id ? { para_id: p.para_id, offset: p.char_offset ?? 0 } : null),
          ...(p.chapter_uid ? { chapter_uid: p.chapter_uid } : null),
        }
      : {};
    const mine = localPos.current;
    const local: StartPosition | null =
      mine && (mine.revision_id === state.revision.id || mine.para_id || mine.chapter_uid)
        ? {
            ...(mine.revision_id === state.revision.id ? { cfi: mine.cfi } : null),
            ...(mine.para_id ? { para_id: mine.para_id, offset: mine.offset } : null),
            ...(mine.chapter_uid ? { chapter_uid: mine.chapter_uid } : null),
          }
        : null;
    // Rule 11: the server position if newer than this phone's, else this phone's. Rule 67: another
    // device more than 5% ahead is offered, and this phone's place stays (Stay is the default).
    let start: StartPosition = server;
    if (opts.startCfi) start = { cfi: opts.startCfi };
    else if (local && mine && p) {
      const otherDevice = p.device_id != null && p.device_id !== myDevice.current;
      const ahead = otherDevice && p.percent > mine.percent + 5 && (server.cfi || server.para_id);
      if (ahead || Date.parse(p.updated_at) <= mine.at) start = local;
    } else if (local) start = local;
    openedWith.current = opts.startCfi
      ? null
      : local && start === local
        ? { at: mine!.at, percent: mine!.percent }
        : p
          ? { at: Date.parse(p.updated_at), percent: p.percent }
          : { at: 0, percent: 0 };
    send({
      type: 'open',
      payload: {
        manifest: {
          book_id: manifest.book_id,
          revision_id: manifest.revision_id,
          total_words: manifest.total_words,
          preview_cut: manifest.preview_cut
            ? { chapter_uid: manifest.preview_cut.chapter_uid, para_id: manifest.preview_cut.para_id }
            : null,
          chapters: manifest.chapters.map((c) => ({
            chapter_uid: c.chapter_uid,
            ord: c.ord,
            title: c.title,
            kind: c.kind,
            words: c.words,
            words_before: c.words_before,
            pages: c.pages,
            price_credits: c.price_credits,
            paragraphs: c.paragraphs,
          })),
        },
        access,
        start,
        settings,
        annotations: drawList,
        gate_room: gateRoom.current,
      },
    });
    track('reader_opened', {
      book_id: bookId,
      source: opts.source ?? (opts.startCfi ? 'link' : 'direct'),
      owned: state.owns_book,
      percent: Math.floor(p?.percent ?? 0),
    });
  }, [phase, manifest, state, access, settings, drawList, send, opts.startCfi, opts.source, track, bookId]);

  useEffect(() => {
    openBook();
  }, [openBook]);

  // Another device's place (rules 11, 67), asked of the server's answer from this opening, never of
  // the state kept on the phone, which may be older than what that device read since. This phone's
  // place is held back until then (syncNow), so it can't replace a newer one unread.
  const asked = q.isFetchedAfterMount || q.fetchStatus === 'paused';
  useEffect(() => {
    if (!asked || phase !== 'ready' || !loc || settledPlace.current) return;
    settledPlace.current = true;
    const p = state?.position;
    const from = openedWith.current;
    const what =
      p && from && q.isFetchedAfterMount
        ? newerPlace(from, p, myDevice.current, loc.cfi !== firstCfi.current)
        : 'stay';
    const cfi = p?.revision_id === state?.revision.id ? p?.cfi : null;
    const to = cfi
      ? { cfi }
      : p?.para_id
        ? { para_id: p.para_id, offset: p.char_offset ?? 0 }
        : p?.chapter_uid
          ? { chapter_uid: p.chapter_uid }
          : null;
    if (what === 'go' && to) return send({ type: 'goTo', payload: to }); // the move is sent on
    if (what === 'offer' && to && !('chapter_uid' in to))
      return setElsewhere({ percent: Math.floor(p!.percent), device: p!.device_name, start: to });
    if (loc.cfi !== firstCfi.current || what === 'stay') void syncNow(loc);
  }, [asked, phase, loc, state, q.isFetchedAfterMount]);

  // Leaving before the server answered: what was read here still goes up.
  const leave = useRef<() => void>(() => undefined);
  leave.current = () => {
    if (!settledPlace.current && loc) void syncNow(loc);
  };
  useEffect(() => () => leave.current(), []);

  // Card heights are measured natively; the page keeps room for them (rule 52–53).
  useEffect(() => {
    // Only the measured heights trigger this; access changes send their own update.
    if (opened.current)
      send({ type: 'access.update', payload: { access, reload_section: false, gate_room: opts.gateRoom } });
  }, [opts.gateRoom.preview, opts.gateRoom.chapter]);

  // ─── Progress (rule 66) ────────────────────────────────────────────────────
  const syncNow = useCallback(
    async (d: RelocateDetail | null = loc) => {
      if (!d || !state || !d.chapter_uid) return;
      // Only opened, not read, and the server hasn't said yet whether another device read on.
      if (!settledPlace.current && d.cfi === firstCfi.current) return;
      clearTimeout(syncTimer.current);
      lastSync.current = Date.now();
      // The Library shows the new place when the reader goes back, online or not (flow 05 rule 34).
      applyProgress(qc, bookId, { percent: d.percent, chapter_uid: d.chapter_uid });
      // Offline, a failed call or maintenance (flow 16 rule 26): the newest place waits on the phone.
      const device = await deviceId().catch(() => null);
      const sent = await sendProgress({
        p_book: bookId,
        p_revision: state.revision.id,
        p_cfi: d.cfi,
        p_chapter_uid: d.chapter_uid,
        p_para_id: d.para_id ?? '',
        p_char_offset: d.offset,
        p_percent: d.percent,
        p_device_id: device ?? undefined,
        p_device_name: Device.modelName ?? undefined,
        p_at: new Date().toISOString(),
      });
      if (!sent) return;
      // Flow 07 rule 24: rooms reading this book see the new place live (capped by the row above).
      const ord = files.current?.manifest?.chapters.find((c) => c.chapter_uid === d.chapter_uid)?.ord;
      if (ord != null) syncRoomProgress(bookId, d.percent, ord);
    },
    [bookId, loc, state, qc],
  );

  const onRelocate = useCallback(
    (d: RelocateDetail) => {
      setLoc(d);
      firstCfi.current ??= d.cfi;
      lastActive.current = Date.now();
      if (state) {
        const lp: LocalPosition = {
          revision_id: state.revision.id,
          cfi: d.cfi,
          para_id: d.para_id,
          offset: d.offset,
          chapter_uid: d.chapter_uid,
          percent: d.percent,
          at: Date.now(),
        };
        localPos.current = lp;
        void AsyncStorage.setItem(posKey(bookId), JSON.stringify(lp)).catch(() => undefined);
      }
      // Pages per session (flow 15 rule 27): standard pages read forward in this session.
      const sess = session.current;
      if (sess) {
        sess.pages += pagesTurned(sess.from, d.percent, files.current?.manifest?.total_words ?? 0);
        sess.from = d.percent;
      }
      const chapterChanged = d.chapter_uid !== lastChapter.current;
      lastChapter.current = d.chapter_uid;
      clearTimeout(syncTimer.current);
      // The next chapter's file, ready before the last page turns.
      if (chapterChanged && d.chapter_uid) {
        const ord = files.current?.manifest?.chapters.find((c) => c.chapter_uid === d.chapter_uid)?.ord;
        if (ord != null) void files.current?.warmChapter(ord + 1, accessRef.current);
      }
      if (!settledPlace.current) return;
      if (chapterChanged || Date.now() - lastSync.current > PROGRESS_EVERY) void syncNow(d);
      else syncTimer.current = setTimeout(() => void syncNow(d), 2000);
    },
    [syncNow, state, bookId],
  );

  // ─── Reading sessions (rule 69): idle over 60 s pauses the clock ──────────
  // Each session is wholly online or offline (flow 15 rule 27, offline share): a change of
  // connection ends it and starts the next. One that can't go up waits on the phone.
  const logSession = useCallback(
    async (end: boolean) => {
      const sess = session.current;
      if (!sess) return;
      if (end) session.current = null;
      if (sess.active < 1) return;
      const seconds = Math.round(sess.active);
      const pages = Math.round(sess.pages * 100) / 100;
      if (end) track('reading_session', { seconds, offline: sess.offline, pages });
      const device = await deviceId().catch(() => null);
      await sendSession({
        p_client_id: sess.id,
        p_book: bookId,
        p_device_id: device ?? undefined,
        p_started_at: new Date(sess.started).toISOString(),
        p_ended_at: new Date().toISOString(),
        p_active_seconds: seconds,
        p_pages: pages,
        p_offline: sess.offline,
      }).catch(() => undefined);
    },
    [bookId, track],
  );
  const reading = phase === 'ready' && loc != null;
  useEffect(() => {
    if (!reading) return;
    const now = Date.now();
    session.current ??= newSession(now, localPos.current?.percent ?? null);
    let sinceLog = 0;
    const t = setInterval(() => {
      const sess = session.current;
      if (!sess) return;
      const at = Date.now();
      const step = (at - sess.tick) / 1000;
      sess.tick = at;
      if (at - lastActive.current <= IDLE_MS) sess.active += step;
      sinceLog += step * 1000;
      if (sinceLog >= SESSION_EVERY) {
        sinceLog = 0;
        void logSession(false);
      }
    }, 5000);
    return () => {
      clearInterval(t);
      void logSession(true);
    };
  }, [reading, logSession]);

  useEffect(() => {
    const sub = AppState.addEventListener('change', (s) => {
      if (s !== 'active') {
        void syncNow();
        void logSession(true);
      } else {
        lastActive.current = Date.now();
        if (phase === 'ready') {
          const now = Date.now();
          session.current ??= newSession(now, localPos.current?.percent ?? null);
        }
        void qc.invalidateQueries({ queryKey: readerKey(bookId) });
      }
    });
    return () => sub.remove();
  }, [syncNow, logSession, qc, bookId, phase]);

  // ─── Charging (rules 54–58) ────────────────────────────────────────────────
  const refresh = useCallback(async () => {
    const fresh = await qc.fetchQuery({
      queryKey: readerKey(bookId),
      queryFn: async () => {
        const { data, error: e } = await supabase.rpc('get_reader_state', { p_book: bookId });
        if (e) throw e;
        return data as unknown as ReaderState;
      },
      staleTime: 0,
    });
    return fresh;
  }, [qc, bookId]);

  const unlockChapter = useCallback(
    async (chapterUid: string, source: 'tap' | 'auto'): Promise<{ ok: boolean; reason?: string }> => {
      if (!state || !files.current || !pending.current || !userId.current)
        return { ok: false, reason: 'not_ready' };
      setCharging(chapterUid);
      const key = chargeKey(
        pending.current,
        { user_id: userId.current, book_id: bookId, chapter_uid: chapterUid },
        () => Crypto.randomUUID(),
      );
      try {
        const { data, error: e } = await supabase.rpc('unlock_chapter', {
          p_book: bookId,
          p_chapter_uid: chapterUid,
          p_source: source,
          p_key: key,
        });
        if (e) throw e;
        const r = data as unknown as {
          status: 'ok' | 'already_unlocked';
          ledger_id: number | null;
          spent: number;
          undo_until: string | null;
          book_completed: boolean;
        };
        confirmCharge(pending.current, userId.current, chapterUid);
        // The key may lag the charge: the card stays busy while /keys is retried with backoff
        // (1, 2, 4 s); the access effect still retries on every later refresh.
        const want = r.book_completed ? undefined : [chapterUid];
        for (let i = 0; ; i++) {
          const fc = files.current;
          const got = await fc.refreshKeys(want).then(
            () => fc.hasKey(chapterUid),
            () => false,
          );
          if (got || i === 3) break;
          await new Promise((res) => setTimeout(res, 1000 * 2 ** i));
        }
        const fresh = await refresh();
        const ok = await files.current.licenceValid();
        const a = accessMap(fresh, files.current, ok);
        setAccess(a);
        send({
          type: 'access.update',
          payload: { access: a, reload_section: true, gate_room: gateRoom.current },
        });
        if (r.status === 'ok' && r.spent > 0) {
          askPush('unlock');
          track('chapter_unlocked', {
            chapter_ord: chapterNumber(fresh, chapterUid),
            price: r.spent,
            source,
          });
          setToast({
            chapter_uid: chapterUid,
            ord: chapterNumber(fresh, chapterUid),
            spent: r.spent,
            ledger_id: r.ledger_id,
            undo_until: r.undo_until ? Date.parse(r.undo_until) : Date.now() + 600_000,
          });
        }
        return { ok: a[chapterUid] === 'unlocked' || a[chapterUid] === 'open' };
      } catch (err) {
        const { code } = rpcError(err);
        track('chapter_unlock_failed', { reason: code === 'network' ? 'offline' : code });
        if (code === 'insufficient_credits') {
          confirmCharge(pending.current, userId.current, chapterUid);
          const price = state.chapters.find((c) => c.chapter_uid === chapterUid)?.price_credits ?? 0;
          track('low_balance_in_reader', { missing: Math.max(0, price - state.balance) });
          setLowFor(chapterUid);
          return { ok: false, reason: 'insufficient_credits' };
        }
        if (code === 'network') return { ok: false, reason: 'offline' };
        if (code === 'payg_off') {
          setNotice(PAYG_OFF_COPY);
          void refresh(); // `pay_as_you_read` false: the reader goes back to the preview gate
          return { ok: false, reason: code };
        }
        if (code === 'auto_off') confirmCharge(pending.current, userId.current, chapterUid);
        return { ok: false, reason: code };
      } finally {
        setCharging(null);
      }
    },
    [state, bookId, refresh, send, track, askPush],
  );

  const undo = useCallback(async () => {
    const t = toast;
    if (!t?.ledger_id || !files.current) return;
    setToast(null);
    const { error: e } = await supabase.rpc('undo_chapter_unlock', {
      p_ledger: t.ledger_id,
      p_key: Crypto.randomUUID(),
    });
    if (e) {
      const { code } = rpcError(e);
      // Codes from `undo_chapter_unlock` (flow 04 rule 59).
      setNotice(
        code === 'already_read'
          ? 'You’ve already read this chapter'
          : code === 'undo_expired'
            ? 'Undo has run out. You can ask Support to return it.'
            : code === 'book_unlocked'
              ? 'You unlocked the whole book, so this can’t be undone'
              : code === 'already_undone'
                ? 'This chapter was already returned'
                : 'Couldn’t undo that. Try again.',
      );
      return;
    }
    track('chapter_undo', {
      seconds_since: Math.max(0, Math.round((Date.now() - (t.undo_until - 600_000)) / 1000)),
    });
    await files.current.forgetKey(t.chapter_uid);
    const fresh = await refresh();
    const a = accessMap(fresh, files.current, await files.current.licenceValid());
    setAccess(a);
    send({
      type: 'access.update',
      payload: { access: a, reload_section: true, gate_room: gateRoom.current },
    });
    // Inside the returned chapter: move back to the end of the chapter before it.
    if (loc?.chapter_uid === t.chapter_uid && manifest) {
      const i = manifest.chapters.findIndex((c) => c.chapter_uid === t.chapter_uid);
      const last = i > 0 ? manifest.chapters[i - 1]?.paragraphs.at(-1) : undefined;
      if (last) send({ type: 'goTo', payload: { para_id: last.id } });
    }
    setNotice(`Chapter ${t.ord} returned · ${t.spent} credits back`);
  }, [toast, refresh, send, loc?.chapter_uid, manifest, track]);

  // ─── Bridge (rule D) ───────────────────────────────────────────────────────
  const onMessage = useCallback(
    async (
      raw: string,
      ui: {
        onTap: (zone: 'left' | 'center' | 'right') => void;
        onMarker: (para: string) => void;
        onAnnotation: (id: string, rect: Rect) => void;
      },
    ) => {
      const m = parseFromWeb(raw);
      if (!m) {
        // The message itself may hold book text, so only the fact is sent.
        captureError(new Error('reader: unknown bridge message'), {
          book_id: bookId,
          bundle_version: BRIDGE_VERSION,
        });
        return;
      }
      switch (m.type) {
        case 'ready':
          step('page');
          ready.current = true;
          opened.current = false;
          openBook();
          return;
        case 'resource.request': {
          const id = m.id!;
          try {
            const bytes = await files.current!.read(m.payload.path, accessRef.current);
            send(
              bytes
                ? { type: 'resource.response', reply_to: id, payload: { bytes_b64: b64(bytes) } }
                : { type: 'resource.response', reply_to: id, payload: { error: 'missing' } },
            );
          } catch (e) {
            send({
              type: 'resource.response',
              reply_to: id,
              payload: { error: String((e as Error).message ?? e) },
            });
          }
          return;
        }
        case 'relocate':
          if (!readyTracked.current) {
            readyTracked.current = true;
            track('reader_ready_ms', {
              ms: Date.now() - openedAt.current,
              from: openedFrom.current,
              ...steps.current,
            });
          }
          onRelocate(m.payload);
          return;
        case 'start.moved':
          setNotice('Your place moved a little after an update');
          return;
        case 'tap':
          lastActive.current = Date.now();
          if (m.payload.zone === 'left') send({ type: 'prev', payload: { unit: 'page' } });
          else if (m.payload.zone === 'right') send({ type: 'next', payload: { unit: 'page' } });
          ui.onTap(m.payload.zone);
          return;
        case 'advance.request': {
          const id = m.id!;
          const { gate_kind, from_chapter_uid } = m.payload;
          // The preview cut holds until the reader picks a way to pay; with Pay as you read it charges
          // the rest of that chapter like any locked chapter (rules 52, 54).
          if (gate_kind === 'preview' && !payGo.current) {
            track('page_turn_held', { gate_kind });
            send({ type: 'advance.decision', reply_to: id, payload: { allow: false, reason: 'preview' } });
            return;
          }
          if (!settings.auto_unlock) {
            track('page_turn_held', { gate_kind });
            send({ type: 'advance.decision', reply_to: id, payload: { allow: false, reason: 'auto_off' } });
            return;
          }
          // No answer in 5 s: tell the reader, keep holding; the same key is reused on retry (rule 55).
          const slow = setTimeout(() => setNotice('Still working. Check your connection.'), 5000);
          const r = await unlockChapter(from_chapter_uid, 'auto');
          clearTimeout(slow);
          if (r.reason === 'offline') setNotice('Connect to unlock this chapter');
          if (!r.ok) track('page_turn_held', { gate_kind });
          send({ type: 'advance.decision', reply_to: id, payload: { allow: r.ok, reason: r.reason } });
          return;
        }
        case 'selection.start':
          lastActive.current = Date.now();
          setSelection(null);
          // A light tap under the finger; iOS has only one long buzz, so none there.
          if (Platform.OS === 'android') Vibration.vibrate(12);
          return;
        case 'selection':
          setSelection(m.payload);
          if (m.payload.clipped) setNotice('That’s a long passage. Highlight a shorter piece.');
          return;
        case 'selection.cleared':
          setSelection(null);
          return;
        case 'marker.tap':
          ui.onMarker(m.payload.para_id);
          return;
        case 'annotation.tap':
          ui.onAnnotation(m.payload.id, m.payload.rect);
          return;
        case 'annotation.reanchored':
          reanchored.current(m.payload);
          return;
        case 'search.result':
          setSearch((cur) =>
            cur
              ? { ...cur, items: m.payload.items, locked_left: m.payload.locked_left, done: m.payload.done }
              : cur,
          );
          return;
        case 'error':
          // Missing or undecryptable files were already fetched again once in BookFiles.read (rule 19).
          setPhase('error');
          setError(m.payload.detail);
          track('reader_error', { code: m.payload.code });
          captureError(new Error(`reader ${m.payload.code}: ${m.payload.detail}`), {
            book_id: bookId,
            revision_id: files.current?.revisionId,
            chapter_uid: m.payload.chapter_uid ?? lastChapter.current,
            bundle_version: BRIDGE_VERSION,
          });
          return;
        default:
          return;
      }
    },
    [openBook, onRelocate, send, settings.auto_unlock, unlockChapter, bookId, track],
  );

  // ─── Settings (rule 63) ────────────────────────────────────────────────────
  const changeSetting = useCallback(
    async <K extends keyof ReaderSettings>(key: K, value: ReaderSettings[K]) => {
      const next = { ...settings, [key]: value };
      setSettings(next);
      send({ type: 'settings.apply', payload: next });
      // Kept with every book on this phone, so the next one opens with it before the server answers.
      qc.setQueriesData<ReaderState>({ queryKey: ['reader-state'] }, (st) =>
        st ? { ...st, reader_settings: { ...st.reader_settings, [key]: settingValue(key, value) } } : st,
      );
      track('settings_changed', { key });
      const { error: e } = await supabase.rpc('set_reader_setting', {
        p_key: key,
        p_value: settingValue(key, value) as never,
      });
      if (e) setNotice('Couldn’t save that setting. It still applies on this phone.');
    },
    [settings, send, track, qc],
  );

  // ─── Annotation sync (rule 43): offline writes wait on the phone ──────────
  const [unsaved, setUnsaved] = useState<ReadonlySet<string>>(new Set());
  const loadUnsaved = useCallback(async () => {
    const uid = userId.current;
    const rows = uid ? await queuedAnnotations(uid) : [];
    setUnsaved(new Set(rows.filter((r) => r.book_id === bookId).map((r) => r.client_id)));
  }, [bookId]);

  // ─── Re-anchoring (rule 44): the bundle found an older annotation's place in this revision ──
  // Saved quietly (no notice: the reader did nothing), a few at a time, with the new revision.
  const reanchorRows = useRef<AnnotationRow[]>([]);
  const reanchorTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const reanchored = useRef<(p: ReanchorPayload) => void>(() => undefined);
  reanchored.current = (p) => {
    const a = annotations.find((x) => x.id === p.id);
    if (!a || !state) return;
    const patch: Partial<Annotation> = {
      cfi_range: p.cfi_range,
      revision_id: state.revision.id,
      chapter_uid: p.chapter_uid ?? a.chapter_uid,
      start_para_id: p.start_para_id ?? a.start_para_id,
      start_char: p.start_char,
      end_para_id: p.end_para_id ?? p.start_para_id ?? a.end_para_id,
      end_char: p.end_char,
      moved: p.moved,
    };
    setAnnotations((l) => l.map((x) => (x.id === p.id ? { ...x, ...patch } : x)));
    reanchorRows.current.push(rowOf({ ...a, ...patch }, bookId, state.revision.id));
    clearTimeout(reanchorTimer.current);
    reanchorTimer.current = setTimeout(() => {
      const rows = reanchorRows.current.splice(0);
      if (rows.length) void saveAnnotations(userId.current, rows).catch(() => undefined);
    }, 500);
  };
  useEffect(
    () => () => {
      clearTimeout(reanchorTimer.current);
      const rows = reanchorRows.current.splice(0);
      if (rows.length) void saveAnnotations(userId.current, rows).catch(() => undefined);
    },
    [],
  );

  const saveRows = useCallback(
    async (rows: AnnotationRow[]) => {
      for (const r of rows) touched.current.add(r.client_id);
      const r = await saveAnnotations(userId.current, rows);
      // The highlight stays drawn either way; a queued one is sent when the network is back.
      if (r === 'queued') setNotice('Saved on this phone. It will sync when you’re back online.');
      else if (r === 'refused') setNotice('Couldn’t save that. Try again.');
      if (r === 'queued' || unsaved.size) void loadUnsaved();
    },
    [loadUnsaved, unsaved.size],
  );

  const online = useOnline();
  useEffect(() => {
    const uid = userId.current;
    if (!uid || phase !== 'ready') return;
    if (online) void flushProgress();
    // A reading session never mixes online and offline time (flow 15 rule 27).
    const sess = session.current;
    if (sess && sess.offline === online) {
      void logSession(true);
      session.current = newSession(Date.now(), sess.from);
    }
    if (online)
      void flushAnnotations(uid)
        .catch(() => 0)
        .then(loadUnsaved);
    else void loadUnsaved();
  }, [online, phase, loadUnsaved, logSession]);

  // Edge case "app killed mid-charge" (rule 56): a charge that never got its answer is sent again
  // with its first key once the book is open and online, so it lands at most once. Sent as `auto`:
  // with Auto-unlock off the server refuses it and the reader taps again.
  const replayed = useRef(false);
  useEffect(() => {
    if (phase !== 'ready' || !online || replayed.current || !pending.current || !userId.current) return;
    replayed.current = true;
    const mine = pendingCharges(pending.current, userId.current).filter((p) => p.book_id === bookId);
    void (async () => {
      for (const p of mine) await unlockChapter(p.chapter_uid, 'auto');
    })();
  }, [phase, online, bookId, unlockChapter]);

  // ─── Passage markers (rule 46): counts per chapter, only up to the furthest place ──
  const markerCounts = useRef(new Map<string, { para_id: string; count: number }[]>());
  const markerChapter = loc?.chapter_uid ?? null;
  useEffect(() => {
    markerCounts.current.clear();
  }, [bookId, revisionId]);
  useEffect(() => {
    // Fetched again on each chapter visit: further reading reveals more markers.
    if (phase === 'ready' && opts.discussions === false) {
      markerCounts.current.clear();
      send({ type: 'markers.set', payload: { list: [] } });
      return;
    }
    if (!markerChapter || phase !== 'ready' || !online) return;
    let live = true;
    void supabase
      .rpc('get_passage_counts', { p_book: bookId, p_chapter_uids: [markerChapter] })
      .then(({ data, error }) => {
        if (!live || error) return;
        markerCounts.current.set(markerChapter, (data ?? []) as { para_id: string; count: number }[]);
        send({ type: 'markers.set', payload: { list: [...markerCounts.current.values()].flat() } });
      });
    return () => {
      live = false;
    };
  }, [markerChapter, phase, online, bookId, send, opts.discussions]);

  // ─── Highlights (rules 35, 41) ─────────────────────────────────────────────
  const highlight = useCallback(
    async (color: HighlightColor, note?: string, from?: SelectionDetail, shareGroup?: string | null) => {
      const sel = from ?? selection;
      if (!sel || !state) return;
      const a: Annotation = {
        id: Crypto.randomUUID(),
        client_id: Crypto.randomUUID(),
        kind: note ? 'note' : 'highlight',
        color,
        cfi_range: sel.cfi_range,
        chapter_uid: sel.chapter_uid,
        start_para_id: sel.para_id_start,
        quote: sel.text.slice(0, 500),
        note_text: note ?? null,
        visibility: shareGroup ? 'club' : 'private',
        revision_id: state.revision.id,
        start_char: sel.start_char ?? 0,
        end_para_id: sel.para_id_end ?? sel.para_id_start,
        end_char: sel.end_char ?? 0,
        shared_group_id: shareGroup ?? null,
        moved: false,
      };
      setAnnotations((l) => [...l, a]);
      if (note) track('note_saved', { shared: !!shareGroup });
      else track('highlight_created', { color });
      send({
        type: 'annotations.set',
        payload: {
          list: [toDraw(a, state.revision.id)],
          replace: false,
        },
      });
      send({ type: 'selection.clear' });
      setSelection(null);
      await saveRows([rowOf(a, bookId, state.revision.id)]);
    },
    [selection, state, bookId, send, saveRows, track],
  );

  /** Add, edit or clear the note on an existing highlight (rule 36). Last write wins (rule 43). */
  const editNote = useCallback(
    async (clientId: string, text: string, shareGroup?: string | null) => {
      const a = annotations.find((x) => x.client_id === clientId);
      if (!a || !state) return;
      const next: Annotation = {
        ...a,
        kind: text ? 'note' : 'highlight',
        note_text: text || null,
        visibility: shareGroup && text ? 'club' : 'private',
        shared_group_id: shareGroup && text ? shareGroup : null,
      };
      setAnnotations((l) => l.map((x) => (x.client_id === clientId ? next : x)));
      if (text) track('note_saved', { shared: !!shareGroup });
      send({
        type: 'annotations.set',
        payload: {
          list: [toDraw(next, state.revision.id)],
          replace: false,
        },
      });
      await saveRows([rowOf(next, bookId, state.revision.id)]);
    },
    [annotations, state, bookId, send, saveRows, track],
  );

  // ─── Bookmarks (rule 40) ───────────────────────────────────────────────────
  const bookmarks = useMemo(() => annotations.filter((a) => a.kind === 'bookmark'), [annotations]);
  /** The bookmark on the page on screen: same chapter and its start paragraph is on this page. */
  const pageBookmark = useMemo(() => {
    if (!loc) return null;
    return (
      bookmarks.find(
        (b) => b.cfi_range === loc.cfi || (b.start_para_id != null && b.start_para_id === loc.start_para),
      ) ?? null
    );
  }, [bookmarks, loc]);

  const toggleBookmark = useCallback(async () => {
    if (!loc || !state) return;
    const existing = pageBookmark;
    const a: Annotation = existing ?? {
      id: Crypto.randomUUID(),
      client_id: Crypto.randomUUID(),
      kind: 'bookmark',
      color: 'yellow',
      cfi_range: loc.cfi,
      chapter_uid: loc.chapter_uid,
      start_para_id: loc.start_para ?? loc.para_id,
      quote: null,
      note_text: null,
      visibility: 'private',
      revision_id: state.revision.id,
      end_para_id: loc.start_para ?? loc.para_id,
      moved: false,
    };
    if (!existing && bookmarks.length >= 200) {
      setNotice('You can keep 200 bookmarks in a book. Remove one first.');
      return;
    }
    setAnnotations((l) => (existing ? l.filter((x) => x.client_id !== a.client_id) : [...l, a]));
    setNotice(existing ? 'Bookmark removed' : 'Page bookmarked');
    await saveRows([rowOf(a, bookId, state.revision.id, !!existing)]);
  }, [loc, state, pageBookmark, bookmarks.length, bookId, saveRows]);

  // ─── Highlight menu: colour and delete (rule 36) ───────────────────────────
  const saveOne = useCallback(
    async (a: Annotation, deleted = false) => {
      if (!state) return;
      await saveRows([rowOf(a, bookId, state.revision.id, deleted)]);
    },
    [state, bookId, saveRows],
  );
  const draw = useCallback(
    (a: Annotation) =>
      send({
        type: 'annotations.set',
        payload: {
          list: [toDraw(a, revisionId)],
          replace: false,
        },
      }),
    [send, revisionId],
  );

  const recolor = useCallback(
    async (clientId: string, color: HighlightColor) => {
      const a = annotations.find((x) => x.client_id === clientId);
      if (!a || a.color === color) return;
      const next = { ...a, color };
      setAnnotations((l) => l.map((x) => (x.client_id === clientId ? next : x)));
      draw(next);
      await saveOne(next);
    },
    [annotations, draw, saveOne],
  );

  /** Deletes at once; the returned function puts it back (the Undo toast, 5 s). */
  const removeAnnotation = useCallback(
    async (clientId: string) => {
      const a = annotations.find((x) => x.client_id === clientId);
      if (!a) return null;
      setAnnotations((l) => l.filter((x) => x.client_id !== clientId));
      send({ type: 'annotations.set', payload: { list: [], replace: false, remove: [a.id] } });
      void saveOne(a, true);
      return () => {
        setAnnotations((l) => [...l, a]);
        draw(a);
        void saveOne(a, false);
      };
    },
    [annotations, send, draw, saveOne],
  );

  // ─── Search in book (rule 25): runs in the bundle over open text only ──────
  const runSearch = useCallback(
    (query: string) => {
      const qy = query.trim();
      if (!qy) {
        setSearch(null);
        return;
      }
      setSearch({ query: qy, items: [], locked_left: false, done: false });
      send({ type: 'search', payload: { query: qy } });
    },
    [send],
  );

  // ─── Pay the rest (rule 61): every key, fresh links, no more chapter stops ─
  const afterBookUnlocked = useCallback(async () => {
    if (!files.current) return;
    await files.current.freshLinks().catch(() => files.current?.refreshKeys().catch(() => undefined));
    const fresh = await refresh();
    const a = accessMap(fresh, files.current, await files.current.licenceValid());
    setAccess(a);
    send({
      type: 'access.update',
      payload: { access: a, reload_section: true, gate_room: gateRoom.current },
    });
    // The whole book downloads for offline reading (s-pay-rest); a failure retries on next open.
    void files.current.downloadAll().catch(() => undefined);
  }, [refresh, send]);

  // ─── Report a problem (rule 26) ────────────────────────────────────────────
  const reportProblem = useCallback(
    async (note: string) => {
      if (!state) throw new Error('not_ready');
      const { error: e } = await supabase.rpc('report_book_problem', {
        p_book: bookId,
        p_revision: state.revision.id,
        p_chapter_uid: loc?.chapter_uid ?? undefined,
        p_cfi: loc?.cfi ?? '',
        p_note: note.trim() || undefined,
      } as never);
      if (e) throw e;
      // ticket_created comes from the support_tickets trigger on the server (flow 14).
    },
    [state, bookId, loc],
  );

  return {
    q,
    state,
    bookmarks,
    pageBookmark,
    toggleBookmark,
    reportProblem,
    editNote,
    recolor,
    removeAnnotation,
    search,
    runSearch,
    clearSearch: () => setSearch(null),
    afterBookUnlocked,
    elsewhere,
    clearElsewhere: () => setElsewhere(null),
    goTo: (payload: { cfi: string } | { chapter_uid: string } | { para_id: string; offset?: number }) =>
      send({ type: 'goTo', payload }),
    phase,
    pageKey,
    error,
    manifest,
    loc,
    access,
    settings,
    selection,
    toast,
    charging,
    lowFor,
    notice,
    annotations,
    unsaved,
    web,
    send,
    onMessage,
    unlockChapter,
    undo,
    changeSetting,
    highlight,
    refresh,
    syncNow,
    clearToast: () => setToast(null),
    clearNotice: () => setNotice(null),
    clearLow: () => setLowFor(null),
    clearSelection: () => {
      send({ type: 'selection.clear' });
      setSelection(null);
    },
    /** Expired licence offline (rule 71): open the free preview with `K_free`. */
    readPreview: () => {
      previewOnly.current = true;
      files.current = null;
      ready.current = false;
      setPhase('loading');
      setAttempt((n) => n + 1);
    },
    retry: () => {
      previewOnly.current = false;
      files.current = null;
      opened.current = false;
      ready.current = false;
      setPhase('loading');
      setAttempt((n) => n + 1);
      void q.refetch();
    },
  };
}

/** Pulled annotations with this phone's unsent writes on top (a queued delete hides its row). */
function withQueued(pulled: Annotation[], waiting: AnnotationRow[]): Annotation[] {
  if (!waiting.length) return pulled;
  const ids = new Set(waiting.map((r) => r.client_id));
  const out = pulled.filter((a) => !ids.has(a.client_id));
  for (const r of waiting) {
    if (r.deleted) continue;
    const old = pulled.find((a) => a.client_id === r.client_id);
    out.push({
      id: old?.id ?? r.client_id,
      client_id: r.client_id,
      kind: r.kind as Annotation['kind'],
      color: ((r.color as HighlightColor | undefined) ?? 'yellow') as HighlightColor,
      cfi_range: r.cfi_range as string,
      chapter_uid: (r.chapter_uid as string | null) ?? null,
      start_para_id: (r.start_para_id as string | null) ?? null,
      quote: (r.quote as string | null) ?? null,
      note_text: (r.note_text as string | null) ?? null,
      visibility: r.visibility === 'club' ? 'club' : 'private',
      revision_id: (r.revision_id as string | null) ?? null,
      start_char: (r.start_char as number | undefined) ?? 0,
      end_para_id: (r.end_para_id as string | null) ?? null,
      end_char: (r.end_char as number | undefined) ?? 0,
      shared_group_id: (r.shared_group_id as string | null) ?? null,
      moved: !!r.moved,
      updated_at: r.updated_at,
    });
  }
  return out;
}

/** "Chapter n": the chapter's number among chapters (parts aren't counted). */
export function chapterNumber(
  s: { chapters: { chapter_uid: string; kind: string; ord: number }[] },
  uid: string,
) {
  const c = s.chapters.find((x) => x.chapter_uid === uid);
  if (!c) return 0;
  return s.chapters.filter((x) => x.kind === 'chapter' && x.ord <= c.ord).length;
}

/** What the bundle draws; an annotation from another revision carries its anchor (rule 44). */
function toDraw(a: Annotation, revision: string | undefined): DrawAnnotation {
  const stale = !!revision && !!a.revision_id && a.revision_id !== revision;
  return {
    id: a.id,
    kind: a.kind,
    color: a.color,
    cfi_range: a.cfi_range,
    para_id: a.start_para_id,
    ...(stale
      ? {
          anchor: {
            chapter_uid: a.chapter_uid,
            start_para_id: a.start_para_id,
            start_char: a.start_char ?? 0,
            end_para_id: a.end_para_id ?? a.start_para_id,
            end_char: a.end_char ?? 0,
            quote: a.quote,
          },
        }
      : null),
  };
}

/**
 * One `upsert_annotations` row with the whole anchor, so a queued edit can still create the row.
 * An annotation keeps the revision its anchor belongs to until it is re-anchored (rule 44).
 */
function rowOf(a: Annotation, bookId: string, revision: string, deleted = false): AnnotationRow {
  return {
    client_id: a.client_id,
    book_id: bookId,
    revision_id: a.revision_id ?? revision,
    kind: a.kind,
    color: a.color,
    cfi_range: a.cfi_range,
    chapter_uid: a.chapter_uid,
    start_para_id: a.start_para_id,
    start_char: a.start_char ?? 0,
    end_para_id: a.end_para_id ?? a.start_para_id,
    end_char: a.end_char ?? 0,
    quote: a.quote,
    note_text: a.note_text,
    visibility: a.visibility,
    shared_group_id: a.visibility === 'club' ? (a.shared_group_id ?? null) : null,
    moved: a.moved ?? false,
    deleted,
    updated_at: new Date().toISOString(),
  };
}

type ReanchorPayload = Extract<WebToNative, { type: 'annotation.reanchored' }>['payload'];
