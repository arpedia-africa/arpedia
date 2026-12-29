import { useMemo, useState } from 'react';
import { Alert, View } from 'react-native';
import { router, useLocalSearchParams } from 'expo-router';
import { useQueryClient } from '@tanstack/react-query';
import { EmptyState, Screen, Skeleton, useTheme, useToast } from '@arpedia/ui';
import {
  arrangeChapters,
  bookPrice,
  creditsToNaira,
  replayEdits,
  standardPages,
  type ChapterEdit,
} from '@arpedia/core';
import { isNetworkError, useSession } from '../../../../features/01/session';
import { useTrack } from '../../../../features/11/analytics';
import { STUDIO_BOOKS } from '../../../../features/11/studio';
import {
  arrangeLive,
  confirmChapters,
  submitDetails,
  SubmitError,
  submitStep,
  useRevisionBook,
  useRevisionOutline,
  useRevisionStatus,
  useStepBack,
} from '../../../../features/11/submit';
import { ChapterSheet, type ChapterPanel } from '../../../../features/11/ChapterSheet';
import { StepFoot, SubmitChaptersView } from '../../../../features/11/SubmitViews';

const num = (n: number) => n.toLocaleString('en-NG');
const plural = (n: number, one: string) => `${num(n)} ${one}${n === 1 ? '' : 's'}`;

/**
 * s-studio-chapters (rules 19–20): detected chapters with word counts and plain flags; rename, add a
 * missing title, move, join, split and remove. Edits are kept here and sent once on Continue
 * (`/v1/books/confirm`), which re-splits long chapters and recounts. `?book=` opens the chapters of
 * that live book instead: Continue makes a draft of the changes (`/v1/books/arrange`), which is
 * previewed and sent to review like any update.
 */
export default function SubmitChapters() {
  const { s } = useTheme();
  const toast = useToast();
  const track = useTrack();
  const qc = useQueryClient();
  const uid = useSession()?.user.id;
  const { rev, book: liveBook } = useLocalSearchParams<{ rev: string; book?: string }>();
  const status = useRevisionStatus(rev);
  const book = useRevisionBook(rev);
  const outline = useRevisionOutline(rev, !!status.data);
  const [edits, setEdits] = useState<ChapterEdit[]>([]);
  const [panel, setPanel] = useState<ChapterPanel | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const rows = useMemo(() => (outline.data ? replayEdits(outline.data, edits) : null), [outline.data, edits]);

  /** Record one edit; the toast takes it back while it is still the last one. */
  const edit = (e: ChapterEdit, done: string) => {
    if (!rows || !arrangeChapters(rows, e)) return;
    const at = edits.length;
    setEdits([...edits, e]);
    toast({
      message: done,
      onUndo: () => setEdits((es) => (es.length === at + 1 ? es.slice(0, at) : es)),
    });
  };

  /** Saves the edits and returns the draft to carry on with, or null when it didn't work. */
  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      let next = rev;
      if (liveBook) next = (await arrangeLive(liveBook, rev, edits)).revision_id;
      else await confirmChapters(rev, edits);
      const n = (op: ChapterEdit['op']) => edits.filter((e) => e.op === op).length;
      track('chapters_confirmed', {
        merged: n('merge_up'),
        renamed: n('rename'),
        moved: n('move'),
        split: n('split'),
        removed: n('remove'),
        live: !!liveBook,
      });
      void qc.invalidateQueries({ queryKey: ['revision-status', next] });
      void qc.invalidateQueries({ queryKey: ['revision-preview-pages', next] });
      void qc.invalidateQueries({ queryKey: ['studio-books', uid] });
      return next;
    } catch (e) {
      setError(e instanceof SubmitError ? e.message : 'Couldn’t save your chapters. Try again.');
      return null;
    } finally {
      setBusy(false);
    }
  };

  const next = async () => {
    const saved = await save();
    if (!saved) return;
    router.replace(submitStep('preview', saved));
    qc.removeQueries({ queryKey: ['revision-outline', rev] });
  };

  // An update made only of chapter changes has no file step before it.
  const first = !!liveBook || !!book.data?.arrangement;
  const leave = () => {
    if (first) return router.canGoBack() ? router.back() : router.replace(STUDIO_BOOKS);
    router.replace(submitDetails(rev));
  };
  const back = () => {
    if (busy) return;
    if (!edits.length) return leave();
    Alert.alert('Keep your chapter changes?', `You made ${plural(edits.length, 'change')}.`, [
      { text: 'Stay here', style: 'cancel' },
      { text: 'Discard', style: 'destructive', onPress: leave },
      // A live book's changes are only kept by going on to the preview.
      ...(liveBook
        ? []
        : [
            {
              text: 'Save and go back',
              onPress: () =>
                void save().then((ok) => {
                  if (!ok) return;
                  leave();
                  qc.removeQueries({ queryKey: ['revision-outline', rev] });
                }),
            },
          ]),
    ]);
  };
  useStepBack(back);

  const d = status.data;
  const failed = status.isError || outline.isError;
  const title = book.data?.books?.title ?? 'your book';
  let body;
  if (failed && !rows) {
    const offline = isNetworkError(status.error ?? outline.error);
    body = (
      <EmptyState
        title={offline ? 'You’re offline' : 'Couldn’t open your chapters'}
        body={offline ? 'Connect to check your chapters.' : 'Something went wrong on our side. Try again.'}
        action={{
          label: 'Try again',
          onPress: () => void Promise.all([status.refetch(), outline.refetch()]),
        }}
      />
    );
  } else if (!d || !rows) {
    body = (
      <View style={{ padding: s(16), gap: s(12) }} accessibilityLabel="Loading">
        {[0, 1, 2, 3, 4].map((i) => (
          <Skeleton key={i} height={s(44)} radius={s(10)} />
        ))}
      </View>
    );
  } else {
    const counted = rows.filter((c) => !c.front);
    const found = plural(counted.length, 'chapter');
    // The server's numbers until something changes; it counts again when the changes are saved.
    let [words, pages, price] = [d.words ?? 0, d.pages ?? 0, d.price_credits ?? 0];
    if (edits.length) {
      const total = (list: typeof rows) => list.reduce((n, c) => n + (c.front ? 0 : c.words), 0);
      const pictures = Math.max(0, pages - standardPages(words));
      words = Math.max(0, words + total(rows) - total(outline.data ?? []));
      pages = standardPages(words, pictures);
      price = bookPrice(pages);
    }
    body = (
      <SubmitChaptersView
        live={!!liveBook}
        sub={liveBook ? 'Readers see the change after review.' : `We found ${found} in ${title}.`}
        flags={[
          ...(error ? [{ tone: 'err' as const, text: error }] : []),
          ...(liveBook ? [] : d.flags).map((f) => ({
            tone: f.blocking ? ('warn' as const) : ('info' as const),
            text: f.message,
          })),
        ]}
        chapters={rows}
        totals={{
          words: `${num(words)} words`,
          pages: `${num(pages)} pages`,
          price: book.data?.books?.is_free
            ? 'Free to read'
            : `${num(price)} credits · ₦${num(creditsToNaira(price))}`,
        }}
        onRename={(at) => setPanel({ mode: 'rename', key: rows[at]!.key })}
        onMore={(at) => setPanel({ mode: 'more', key: rows[at]!.key })}
        onBack={back}
      />
    );
  }

  return (
    <Screen
      top="org"
      contentStyle={{ flexGrow: 1 }}
      footer={
        <StepFoot
          label={liveBook ? 'Preview the changes' : 'Looks right, continue'}
          onPress={() => void next()}
          loading={busy}
          disabled={!rows || busy || (!!liveBook && !edits.length)}
        />
      }
    >
      {body}
      <ChapterSheet chapters={rows ?? []} panel={panel} onPanel={setPanel} onEdit={edit} />
    </Screen>
  );
}
