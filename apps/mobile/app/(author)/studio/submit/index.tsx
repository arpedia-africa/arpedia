import { useEffect, useRef, useState } from 'react';
import { Alert } from 'react-native';
import { router, useLocalSearchParams } from 'expo-router';
import { useNetInfo } from '@react-native-community/netinfo';
import { useQueryClient } from '@tanstack/react-query';
import { Screen } from '@arpedia/ui';
import { useSession } from '../../../../features/01/session';
import { useTrack } from '../../../../features/11/analytics';
import { fileSize, STUDIO } from '../../../../features/11/application';
import { startUpload } from '../../../../features/11/convert';
import { useStudioBooks } from '../../../../features/11/studio';
import {
  coverLine,
  draftCoverFile,
  pickCover,
  pickManuscript,
  saveDraftCover,
  saveDraftDetails,
  SubmitError,
  submitStep,
  useRevisionBook,
  type PickedFile,
} from '../../../../features/11/submit';
import {
  StepFoot,
  SubmitUploadView,
  type SourceType,
  type SubmitErrors,
  type SubmitValues,
} from '../../../../features/11/SubmitViews';

/**
 * s-studio-submit (rule 17): manuscript, cover, title, subtitle, up to 3 genres, description.
 * Continue needs file, cover, title, a genre and a description. `?book=` uploads a new file for an
 * existing book (update, or Upload new file after Changes requested). `?rev=` is Back from the
 * chapters: the draft's own file, cover and details, where only what changed is saved. A new file
 * starts the chapters again, so it is asked first.
 */
export default function SubmitUpload() {
  const track = useTrack();
  const qc = useQueryClient();
  const net = useNetInfo();
  const uid = useSession()?.user.id;
  const { book, replace, rev } = useLocalSearchParams<{ book?: string; replace?: string; rev?: string }>();
  const draft = useRevisionBook(rev);
  const [values, setValues] = useState<SubmitValues>({
    source: 'docx',
    title: '',
    subtitle: '',
    genres: [],
    description: '',
  });
  const [file, setFile] = useState<PickedFile | null>(null);
  const [cover, setCover] = useState<(PickedFile & { width?: number; height?: number }) | null>(null);
  const [errors, setErrors] = useState<SubmitErrors>({});
  const [busy, setBusy] = useState(false);
  /** Going back to a draft: which of its uploaded files stay as they are. */
  const [kept, setKept] = useState({ file: !!rev, cover: !!rev });
  const filled = useRef(false);
  useEffect(() => {
    const d = draft.data;
    if (!d || filled.current) return;
    filled.current = true;
    const m = (d.meta ?? {}) as Partial<Record<'title' | 'subtitle' | 'description', string>> & {
      genres?: string[];
    };
    setValues({
      source: d.source_type as SourceType,
      title: m.title ?? d.books?.title ?? '',
      subtitle: m.subtitle ?? d.books?.subtitle ?? '',
      genres: m.genres ?? d.books?.genres ?? [],
      description: m.description ?? d.books?.description ?? '',
    });
    if (!d.cover_key) setKept((k) => ({ ...k, cover: false }));
  }, [draft.data]);
  const books = useStudioBooks(uid);
  const newBookOk = useRef(false);
  /** An upload stopped by the connection: it resumes by itself once the phone is back online. */
  const paused = useRef(false);
  const netRef = useRef<boolean | null>(null);
  // "Update it" on the duplicate-title prompt: carry on as an upload for that book.
  const [updateNext, setUpdateNext] = useState(false);
  useEffect(() => {
    if (!updateNext || !book) return;
    setUpdateNext(false);
    void next();
  });

  const back = () => (router.canGoBack() ? router.back() : router.replace(STUDIO));

  /** A new manuscript replaces the one the chapters came from. */
  const askReplace = (then: () => void) =>
    Alert.alert(
      'Replace your manuscript?',
      'We find the chapters again in the new file. Changes you made to the chapters are lost.',
      [
        { text: 'Keep it', style: 'cancel' },
        {
          text: 'Replace it',
          style: 'destructive',
          onPress: () => {
            setKept((k) => ({ ...k, file: false }));
            then();
          },
        },
      ],
    );

  const choose = async (what: 'file' | 'cover') => {
    setErrors((e) => ({ ...e, [what]: undefined }));
    try {
      if (what === 'file') {
        const f = await pickManuscript(values.source);
        if (f) {
          setFile(f);
          if (!values.title) setValues((v) => ({ ...v, title: titleFromName(f.name) }));
        }
      } else {
        const c = await pickCover();
        if (c) setCover(c);
      }
    } catch (e) {
      setErrors((x) => ({
        ...x,
        [what]: e instanceof SubmitError ? e.message : 'Couldn’t open that file. Try again.',
      }));
    }
  };

  const next = async () => {
    const err: SubmitErrors = {};
    if (!file && !kept.file) err.file = 'Choose your manuscript.';
    if (!cover && !kept.cover) err.cover = 'Add a cover image.';
    if (!values.title.trim()) err.title = 'Add the title readers will see.';
    if (!values.genres.length) err.genres = 'Pick at least one genre.';
    if (values.description.trim().length < 20) err.description = 'Write two or three sentences for readers.';
    setErrors(err);
    if (Object.keys(err).length) return;
    if (rev && kept.file) return void saveDraft(rev);
    if (!file) return;
    // Edge case: the same author sending a title they already have is asked to update that book.
    const same = book || rev ? null : books.data?.find((b) => sameTitle(b.title, values.title));
    if (same && !newBookOk.current) {
      Alert.alert('You already have this book', `Update “${same.title}” instead?`, [
        {
          text: 'It’s a new book',
          onPress: () => {
            newBookOk.current = true;
            void next();
          },
        },
        {
          text: 'Update it',
          onPress: () => {
            router.setParams({ book: same.book_id });
            setUpdateNext(true);
          },
        },
      ]);
      return;
    }

    setBusy(true);
    track('book_submit_started', { source_type: values.source });
    track('book_upload_started', { source_type: values.source, bytes: file.size });
    try {
      const image = cover ?? (await draftCoverFile(draft.data!.cover_key!));
      const id = await startUpload(
        values,
        file,
        image,
        draft.data?.book_id ?? book,
        !!rev || replace === '1',
      );
      void qc.invalidateQueries({ queryKey: ['studio-books', uid] });
      void qc.invalidateQueries({ queryKey: ['studio-home', uid] });
      router.replace(submitStep('processing', id));
    } catch (e) {
      const msg =
        e instanceof SubmitError ? e.message : 'Upload didn’t finish. Check your connection and try again.';
      // Offline: the upload pauses (parts already sent are kept) and carries on once back online.
      const lost = msg.startsWith('Upload didn’t finish');
      paused.current = lost;
      setErrors({
        form:
          lost && netRef.current === false ? 'Upload paused. It carries on when you’re back online.' : msg,
      });
    } finally {
      setBusy(false);
    }
  };

  /** Back to the chapters with the new details and cover; the file and its chapters stay. */
  const saveDraft = async (id: string) => {
    setBusy(true);
    try {
      await saveDraftDetails(id, values);
      if (cover) await saveDraftCover(id, cover);
      void qc.invalidateQueries({ queryKey: ['studio-books', uid] });
      void qc.invalidateQueries({ queryKey: ['revision-status', id] });
      await qc.invalidateQueries({ queryKey: ['revision-book', id] });
      router.replace(submitStep('chapters', id));
    } catch (e) {
      setErrors({ form: e instanceof SubmitError ? e.message : 'Couldn’t save your changes. Try again.' });
    } finally {
      setBusy(false);
    }
  };

  const offline = net.isConnected === false;
  const nextRef = useRef(next);
  nextRef.current = next;
  netRef.current = net.isConnected;
  useEffect(() => {
    if (offline || !paused.current) return;
    paused.current = false;
    void nextRef.current();
  }, [offline]);
  return (
    <Screen
      top="org"
      contentStyle={{ flexGrow: 1 }}
      footer={
        <StepFoot
          label={
            offline ? 'Connect to upload' : busy ? (rev && kept.file ? 'Saving…' : 'Uploading…') : 'Continue'
          }
          onPress={() => void next()}
          loading={busy}
          disabled={offline || (!!rev && !draft.data)}
        />
      }
    >
      <SubmitUploadView
        values={values}
        file={
          file
            ? { name: file.name, line: `${fileSize(file.size)} · ready to upload` }
            : kept.file
              ? { name: 'Your manuscript', line: 'Uploaded' }
              : null
        }
        cover={
          cover
            ? { name: cover.name, line: coverLine(cover, fileSize(cover.size)) }
            : kept.cover
              ? { name: 'Your cover', line: 'Uploaded' }
              : null
        }
        errors={errors}
        onChange={(v) => {
          if (kept.file && v.source && v.source !== values.source)
            return askReplace(() => setValues((cur) => ({ ...cur, ...v })));
          setValues((cur) => ({ ...cur, ...v }));
          // a manuscript of the other type no longer fits the choice
          if (v.source && file && !file.name.toLowerCase().endsWith(`.${v.source}`)) setFile(null);
        }}
        onPickFile={() => void choose('file')}
        onRemoveFile={() => (kept.file ? askReplace(() => {}) : setFile(null))}
        onPickCover={() => void choose('cover')}
        onRemoveCover={() => (cover ? setCover(null) : setKept((k) => ({ ...k, cover: false })))}
        onBack={back}
      />
    </Screen>
  );
}

/** Titles match ignoring case, spacing and punctuation ("Market Day" = "market  day!"). */
function sameTitle(a: string, b: string) {
  const norm = (t: string) =>
    t
      .toLowerCase()
      .replace(/[^\p{L}\p{N}]+/gu, ' ')
      .trim();
  return norm(a) !== '' && norm(a) === norm(b);
}

/** "market-day-in-onitsha-final.docx" → "Market Day In Onitsha Final" as a starting title. */
function titleFromName(name: string) {
  return name
    .replace(/\.[^.]+$/, '')
    .replace(/[-_]+/g, ' ')
    .replace(/\b(final|draft|v\d+)\b/gi, '')
    .trim()
    .replace(/\s+/g, ' ')
    .replace(/\b\w/g, (m) => m.toUpperCase());
}
