import { useState } from 'react';
import { router, type Href } from 'expo-router';
import { Btn, Callout, Screen, Sheet, Text, useTheme, useToast } from '@arpedia/ui';
import {
  APPEAL_SENT,
  CLAIM_ANSWER_SENT,
  claimAction,
  claimCallout,
  studioBookLine,
  type AuthorClaim,
} from '@arpedia/core';
import { ownCoverUri } from '@/lib/cover';
import { isNetworkError, useSession } from '../../../features/01/session';
import { useOnline } from '../../../features/09/data';
import { useCreateAppeal } from '../../../features/14/appeal';
import { AppealSheet } from '../../../features/14/AppealViews';
import { useAuthorClaims, useRespondToClaim } from '../../../features/14/claims';
import { ClaimAnswerSheet } from '../../../features/14/ClaimViews';
import { shortDate } from '../../../features/11/application';
import { loadJob } from '../../../features/11/convert';
import {
  bookCountsLine,
  num,
  toneFor,
  useSetFree,
  useStudioBooks,
  useStudioHome,
  type StudioBook,
} from '../../../features/11/studio';
import { StudioBooksView, type StudioBookModel } from '../../../features/11/StudioViews';
import { editChapters, SUBMIT, submitStep } from '../../../features/11/submit';

/** s-studio-books: every book with its status and one next action (rules 14–16). */
export default function StudioBooks() {
  const { s } = useTheme();
  const toast = useToast();
  const session = useSession();
  const uid = session?.user.id;
  const books = useStudioBooks(uid);
  const home = useStudioHome(uid);
  const suspended = home.data?.status === 'suspended';
  const state = books.data
    ? 'ready'
    : books.isError
      ? isNetworkError(books.error)
        ? 'offline'
        : 'failed'
      : 'loading';
  const back = () => (router.canGoBack() ? router.back() : router.replace('/studio'));
  const submit = () => router.push(SUBMIT);
  const act = (m: StudioBookModel) => {
    const b = books.data?.find((x) => x.book_id === m.id);
    if (!b) return;
    if (m.action === 'Continue') {
      // A conversion this phone started resumes from its saved file (rule 23).
      if (b.draft_step === 'upload')
        return void loadJob(b.revision_id).then((job) =>
          router.push(job ? submitStep('processing', b.revision_id) : continueStep(b)),
        );
      return router.push(continueStep(b));
    }
    return router.push(`/studio/submit?book=${b.book_id}` as Href);
  };
  // Flow 14 rule 26: a rejected book is appealed in the app (within 14 days); a take-down by email.
  const online = useOnline();
  const appeal = useCreateAppeal(uid);
  const [appealing, setAppealing] = useState<StudioBook | null>(null);
  const howToAppeal = (m: StudioBookModel) => {
    const b = books.data?.find((x) => x.book_id === m.id);
    if (b && b.revision_status === 'rejected') {
      appeal.reset();
      return setAppealing(b);
    }
    toast({ message: 'Write to authors@arpedia.africa with the book title to appeal' });
  };
  const sendAppeal = (text: string) => {
    if (!appealing) return;
    appeal.mutate(
      { type: 'book_rejection', id: appealing.revision_id, text },
      {
        onSuccess: () => {
          setAppealing(null);
          toast({ message: APPEAL_SENT });
        },
      },
    );
  };

  // Flow 14 rule 31: a claim staff sent to the author is answered on the book's card.
  const claims = useAuthorClaims(uid);
  const respond = useRespondToClaim(uid);
  const [answering, setAnswering] = useState<AuthorClaim | null>(null);
  const claimFor = (bookId: string) => claims.data?.find((c) => c.book_id === bookId) ?? null;
  const openClaim = (m: StudioBookModel) => {
    const c = claimFor(m.id);
    if (!c) return;
    respond.reset();
    setAnswering(c);
  };
  const sendAnswer = (text: string) => {
    if (!answering) return;
    respond.mutate(
      { id: answering.id, text },
      {
        onSuccess: () => {
          setAnswering(null);
          toast({ message: CLAIM_ANSWER_SENT });
        },
      },
    );
  };
  // Rule 26: the switch asks first, because it changes what the author earns.
  const setFree = useSetFree(uid);
  const [freeing, setFreeing] = useState<StudioBook | null>(null);
  const [freeOpen, setFreeOpen] = useState(false);
  const askFree = (m: StudioBookModel) => {
    const b = books.data?.find((x) => x.book_id === m.id);
    if (!b) return;
    setFree.reset();
    setFreeing(b);
    setFreeOpen(true);
  };
  const free = !!freeing?.is_free;
  const saveFree = () => {
    if (!freeing) return;
    setFree.mutate(
      { book: freeing.book_id, on: !free },
      {
        onSuccess: () => {
          setFreeOpen(false);
          toast({
            message: free ? `${freeing.title} has its price back` : `${freeing.title} is free to read`,
          });
        },
      },
    );
  };
  const editLive = (m: StudioBookModel) => {
    const b = books.data?.find((x) => x.book_id === m.id);
    if (b?.live_revision_id) router.push(editChapters(b.book_id, b.live_revision_id));
  };
  const answeringTitle = answering
    ? (books.data?.find((b) => b.book_id === answering.book_id)?.title ?? '')
    : '';

  return (
    <Screen top="org" contentStyle={{ flexGrow: 1 }}>
      <StudioBooksView
        sub={books.data ? (books.data.length ? bookCountsLine(null, books.data) : 'Nothing here yet') : ' '}
        books={
          books.data?.map((b) => toModel(b, suspended, claimFor(b.book_id), session?.access_token)) ?? null
        }
        state={state}
        onBack={back}
        onSubmit={submit}
        canSubmit={!suspended}
        onRetry={() => void books.refetch()}
        onAction={(b) => (b.status === 'taken_down' || b.status === 'rejected' ? howToAppeal(b) : act(b))}
        onClaim={openClaim}
        onEdit={editLive}
        onFree={askFree}
      />
      <Sheet
        open={freeOpen}
        onClose={() => setFreeOpen(false)}
        title={free ? 'Put the price back?' : 'Make it free to read?'}
        footer={
          <Btn
            label={free ? 'Put the price back' : 'Make it free'}
            block
            loading={setFree.isPending}
            disabled={setFree.isPending || !online}
            onPress={saveFree}
          />
        }
      >
        <Text size={14.5} style={{ lineHeight: s(14.5) * 1.5 }}>
          {free
            ? `New readers pay ${freeing?.price_credits ? `${num(freeing.price_credits)} credits` : 'the usual price'} for ${freeing?.title ?? 'this book'} again. Anyone who paid before keeps the whole book.`
            : `Anyone signed in reads the whole of ${freeing?.title ?? 'this book'} without paying. You earn nothing from free reads.`}
        </Text>
        <Text size={13.5} color="ink2" style={{ lineHeight: s(13.5) * 1.45 }}>
          {free
            ? 'People who were reading it free stop where the 10% preview ends until they pay.'
            : 'Readers who already paid keep the book, and what you earned from them stays yours. You can put the price back any time.'}
        </Text>
        {!online ? (
          <Callout tone="warn">You’re offline. Connect to change this.</Callout>
        ) : setFree.error ? (
          <Callout tone="err">{setFree.error.message}</Callout>
        ) : null}
      </Sheet>
      <ClaimAnswerSheet
        claim={answering}
        bookTitle={answeringTitle}
        offline={!online}
        sending={respond.isPending}
        error={respond.error ? respond.error.message : null}
        onClose={() => setAnswering(null)}
        onSend={sendAnswer}
      />
      <AppealSheet
        open={!!appealing}
        title={appealing ? `We didn't publish ${appealing.title}` : ''}
        offline={!online}
        sending={appeal.isPending}
        error={appeal.error ? appeal.error.message : null}
        onClose={() => setAppealing(null)}
        onSend={sendAppeal}
      />
    </Screen>
  );
}

/** Rule 23: a draft reopens at the step it was left on. */
function continueStep(b: StudioBook): Href {
  const step = b.draft_step;
  if (step === 'upload') return `/studio/submit?book=${b.book_id}&replace=1` as Href;
  if (step === 'chapters') return submitStep('chapters', b.revision_id);
  if (step === 'preview') return submitStep('preview', b.revision_id);
  return submitStep('processing', b.revision_id);
}

/** Where the Free to read switch shows: books readers have, or will once they are out. */
const HAS_PRICE = new Set(['live', 'update_draft', 'update_in_review', 'in_review', 'scheduled']);

function toModel(
  b: StudioBook,
  suspended: boolean,
  claim: AuthorClaim | null,
  token: string | undefined,
): StudioBookModel {
  const cover = ownCoverUri(b.cover_key);
  const line = studioBookLine(b.author_status, b.revision_no, b.live_revision_no);
  const isLive = b.author_status === 'live' || b.author_status.startsWith('update_');
  const meta = [
    b.chapters ? `${num(b.chapters)} chapter${b.chapters === 1 ? '' : 's'}` : null,
    b.is_free ? 'Free to read' : b.price_credits ? `${num(b.price_credits)} credits` : null,
  ]
    .filter(Boolean)
    .join(' · ');
  let soft: string | null = line.note;
  let update: string | null = null;
  if (isLive) {
    soft = meta || null;
    update = line.note;
  } else if (b.author_status === 'draft') {
    soft = `Uploaded ${shortDate(b.updated_at)}. ${line.note}.`;
  } else if (b.author_status === 'changes_requested') {
    soft = null;
  } else if (b.author_status === 'taken_down' && b.unpublish_reason) {
    soft = `Taken down: ${b.unpublish_reason.replace(/_/g, ' ')}. ${line.note}.`;
  } else if (soft) {
    soft = `${soft}.`;
  }
  return {
    id: b.book_id,
    title: b.title,
    tone: toneFor(b.book_id),
    cover: cover && token ? { uri: cover, headers: { Authorization: `Bearer ${token}` } } : undefined,
    status: b.author_status,
    label: line.label,
    line: soft,
    update,
    issues: b.author_status === 'changes_requested' ? b.issues.map((i) => `Editor: ${i}`) : [],
    // Suspended authors keep live books readable but cannot upload (States: edge cases).
    action: suspended && line.action !== 'How to appeal' ? null : line.action,
    // A suspended author can still answer: rule 31 gives every author the chance to respond.
    claim: claim ? { text: claimCallout(claim), action: claimAction(claim) } : null,
    editable: !suspended && !claim && b.author_status === 'live' && !!b.live_revision_id,
    free: suspended || claim || !HAS_PRICE.has(b.author_status) ? null : !!b.is_free,
  };
}
