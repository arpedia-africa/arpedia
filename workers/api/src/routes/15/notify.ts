import { ledgerDay, naira } from '@arpedia/core';
import { serviceDb } from '../../db';
import type { Env } from '../../env';
import { sendTemplateEmail } from './email';

// Flow 15 · the notification and email dispatcher for the notice queues other flows write to:
// user_notify (gifts, tips, likes, comments, DMs, billing, refunds, payouts, payout account),
// author_notify (applications), book_notify (pipeline) and trust_notify (moderation, appeals,
// claims, staff alerts; drained by flow 14's drainTrustOutbox, which hands its notices here).
// Each notice becomes pushes (enqueue_push → push_fanout, so push types, preferences, quiet hours
// and the in-app feed apply as for every push) and template emails. Copy is plain and friendly.

type Db = ReturnType<typeof serviceDb>;

export const NOTIFY_QUEUES = ['user_notify', 'author_notify', 'book_notify'] as const;

export interface Notice {
  kind: string;
  [field: string]: unknown;
}

export interface Lookup {
  users: Record<string, { email: string | null; first_name: string; name: string }>;
  books: Record<string, { title: string; author_id: string | null }>;
  staff: Record<string, string[]>;
  /** Alert kinds each staff member turned off on My account (flow 16 rule 40). */
  staff_off?: Record<string, string[]>;
  followers: Record<string, string[]>;
}

export interface Push {
  type: string;
  user_ids: string[];
  data: {
    vars: Record<string, string>;
    target?: { kind: string; id?: string; screen?: string; url?: string };
    actor_id?: string;
    book_id?: string;
  };
}
export interface Mail {
  key: string;
  user_id: string;
  vars: Record<string, string>;
  /** sanction_notice: the decision the email's appeal link is for (spec check 14-20). */
  appeal_action?: string;
}
export interface Plan {
  push: Push[];
  mail: Mail[];
}

const str = (v: unknown) => (typeof v === 'string' ? v : v == null ? '' : String(v));
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// Ids that aren't uuids are ignored, so one malformed notice can't fail the batch lookup.
const id = (v: unknown) => (typeof v === 'string' && UUID.test(v) ? v : null);
const ids = (v: unknown) =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && UUID.test(x)) : [];
const day = (v: unknown) => (typeof v === 'string' && v ? ledgerDay(v) : '');
const money = (v: unknown) => (typeof v === 'number' ? naira(v) : '');
const firstLine = (v: unknown) => str(v).split('\n')[0]!.slice(0, 140);

/** The switches on My account (flow 16 rule 40). */
export type StaffAlertKind =
  | 'high_severity_reports'
  | 'failed_payouts'
  | 'copyright_claims'
  | 'new_applications'
  | 'new_books'
  | 'applications_waiting'
  | 'system_health';

/** Staff notices go to everyone holding the role (Super admins always), minus their switched-off alerts. */
const STAFF_ROLE: Record<string, string> = {
  application_received: 'publisher',
  application_sla: 'publisher',
  book_arrived: 'publisher',
  staff_alert: 'moderator',
  finance_alert: 'finance',
  payout_alert: 'finance',
  claim_new: 'publisher',
  claim_deadline: 'publisher',
  system_alert: 'operations_admin',
  ticket_late: 'support',
};

/** Finance alerts from flow 09's payments_out queue. */
const FINANCE_ALERT: Record<string, [subject: string, message: string]> = {
  chargeback: [
    'A web payment was disputed (chargeback)',
    'Unspent credits were taken back and the plan ended. The Flutterwave fee is lost. See Credits → Anomalies.',
  ],
  duplicate_charge: [
    'A reader was charged twice within a minute',
    'The second charge is waiting in Refunds as "Refund the duplicate".',
  ],
  // Flow 09 store_reconcile (weekly).
  store_unmatched: [
    'Store payments do not match our records',
    "This week's check found payments that Google Play or Flutterwave and Arpedia disagree on. See Credits → Anomalies.",
  ],
  store_reconcile_failed: [
    "This week's store payment check did not run",
    'Google Play or Flutterwave did not answer the weekly check. It runs again next Monday.',
  ],
};

/** Book notices that name the book's author by `author_id` or only by `book_id`. */
function recipientOf(n: Notice, l?: Lookup): string | null {
  const direct = id(n.user_id) ?? id(n.author_id);
  if (direct) return direct;
  const book = id(n.book_id);
  return book ? (l?.books[book]?.author_id ?? null) : null;
}

/** Which people, books, staff roles and followers a batch needs looking up. */
export function needs(notices: Notice[]) {
  const users = new Set<string>();
  const books = new Set<string>();
  const roles = new Set<string>();
  const followAuthors = new Set<string>();
  for (const n of notices) {
    for (const k of ['user_id', 'author_id', 'from_user_id'] as const) {
      const v = id(n[k]);
      if (v) users.add(v);
    }
    for (const u of ids(n.user_ids)) users.add(u);
    const b = id(n.book_id);
    if (b) books.add(b);
    const role = typeof n.role === 'string' ? n.role : STAFF_ROLE[n.kind];
    if (role) roles.add(role);
    if (n.kind === 'book_live' && id(n.author_id)) followAuthors.add(n.author_id as string);
  }
  return { users: [...users], books: [...books], roles: [...roles], followAuthors: [...followAuthors] };
}

/** Second pass: staff, followers and book authors found in the first lookup need names and emails. */
export function moreUsers(l: Lookup): string[] {
  const out = new Set<string>();
  for (const list of [...Object.values(l.staff), ...Object.values(l.followers)])
    for (const u of list) out.add(u);
  for (const b of Object.values(l.books)) if (b.author_id) out.add(b.author_id);
  return [...out].filter((u) => !l.users[u]);
}

/**
 * What one notice turns into. Unknown kinds turn into nothing (and are acked).
 * `admin` is the console's address (ADMIN_URL), for staff alerts that link to the thing to act on.
 */
export function plan(n: Notice, l: Lookup, admin?: string): Plan {
  const push: Push[] = [];
  const mail: Mail[] = [];
  const to = recipientOf(n, l);
  const sender = l.users[str(n.from_user_id)]?.name ?? 'Someone';
  const book = l.books[str(n.book_id)]?.title ?? 'your book';
  const notice = (title: string, body: string, target?: Push['data']['target'], type = 'account_notice') => {
    if (to)
      push.push({ type, user_ids: [to], data: { vars: { title, body }, ...(target ? { target } : {}) } });
  };
  const social = (title: string, body: string, target?: Push['data']['target']) => {
    if (to)
      push.push({
        type: 'social_notice',
        user_ids: [to],
        data: {
          vars: { title, body },
          ...(target ? { target } : {}),
          ...(id(n.from_user_id) ? { actor_id: n.from_user_id as string } : {}),
        },
      });
  };
  const typed = (
    type: string,
    vars: Record<string, string> = {},
    target?: Push['data']['target'],
    who = to,
  ) => {
    if (who) push.push({ type, user_ids: [who], data: { vars, ...(target ? { target } : {}) } });
  };
  const email = (key: string, vars: Record<string, string> = {}, who = to) => {
    if (who) mail.push({ key, user_id: who, vars });
  };
  // `pref` is the My account switch the alert falls under; High-severity reports always arrive.
  const staff = (role: string, subject: string, message: string, pref?: StaffAlertKind) => {
    for (const u of l.staff[role] ?? []) {
      if (pref && l.staff_off?.[u]?.includes(pref)) continue;
      mail.push({ key: 'staff_alert', user_id: u, vars: { subject, message } });
    }
  };
  /** New work for Publishers and Super admins: email and phone, both opening the page to act on. */
  const newWork = (title: string, message: string, path: string, pref: StaffAlertKind, by: string | null) => {
    const url = admin ? `${admin.replace(/\/+$/, '')}${path}` : null;
    const who = (l.staff.publisher ?? []).filter((u) => u !== by && !l.staff_off?.[u]?.includes(pref));
    if (!who.length) return;
    for (const u of who)
      mail.push({
        key: 'staff_alert',
        user_id: u,
        vars: { subject: title, message: url ? `${message}\n${url}` : message },
      });
    push.push({
      type: 'staff_alert',
      user_ids: who,
      data: { vars: { title, body: message }, ...(url ? { target: { kind: 'web', url } } : {}) },
    });
  };
  const studio = { kind: 'screen', screen: 'studio' };
  const earnings = { kind: 'screen', screen: 'earnings' };
  const post = id(n.post_id) ? { kind: 'post', id: n.post_id as string } : undefined;

  switch (n.kind) {
    // ─── user_notify ───
    case 'gift_received':
      social(
        `${sender} sent you a book`,
        `${book} is in your library now`,
        id(n.book_id) ? { kind: 'book', id: n.book_id as string } : undefined,
      );
      break;
    case 'tip_received':
      // A tip from the author profile (flow 08, `tip_author_profile`) has no book.
      notice(
        `${sender} tipped you`,
        id(n.book_id)
          ? `${str(n.credits)} credits for ${book}`
          : `${str(n.credits)} credits from your profile`,
        earnings,
      );
      break;
    case 'post_liked':
      social(`${sender} liked your post`, 'Open to see it', post);
      break;
    case 'post_comment':
      social(`${sender} commented on your post`, 'Open to read it', post);
      break;
    case 'comment_reply':
      social(`${sender} replied to your comment`, 'Open to read it', post);
      break;
    case 'dm_message':
      social(
        `New message from ${sender}`,
        'Open to read it',
        id(n.group_id) ? { kind: 'group', id: n.group_id as string } : undefined,
      );
      break;
    case 'verify_email':
      // The link is issued at send time (deliverNotices), so a retry never mails a dead token.
      email('verify_email');
      break;
    case 'welcome':
      email('welcome');
      break;
    case 'receipt':
      email('receipt', { amount: money(n.amount_kobo), item: str(n.item), date: day(n.paid_at) });
      break;
    case 'billing_issue':
      typed('renewal_failed', {}, { kind: 'screen', screen: 'plans' });
      email('renewal_failed', { plan: '', amount: '', date: '' });
      break;
    case 'refund_done':
      notice('Your refund is on its way', 'It can take 5 to 10 working days to reach your card', {
        kind: 'screen',
        screen: 'credits',
      });
      email('refund_done');
      break;
    case 'refund_declined':
      notice('About your refund request', 'We’ve emailed you our answer', {
        kind: 'screen',
        screen: 'credits',
      });
      email('refund_declined', { note: str(n.note) });
      break;
    case 'plan_extended':
      notice(`We’ve added ${str(n.days)} days to your plan`, 'Enjoy the extra reading time', {
        kind: 'screen',
        screen: 'plans',
      });
      break;
    case 'credits_granted': {
      // Flow 14 rule 38: sent only once a staff grant is in the balance (never while it waits).
      const credits = str(n.credits).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
      notice(`We added ${credits} credits to your account`, firstLine(n.message) || 'Enjoy your reading', {
        kind: 'screen',
        screen: 'credits',
      });
      break;
    }
    case 'renewal_reminder': {
      const plan = str(n.plan).replace(/^./, (c) => c.toUpperCase());
      const date = day(n.period_end);
      const amount = money(n.price_kobo);
      notice(`Your ${plan} plan renews on ${date}`, `${amount} will be charged then. Manage it in Plans`, {
        kind: 'screen',
        screen: 'plans',
      });
      email('renewal_reminder', { plan, amount, date });
      break;
    }
    case 'payout_paid':
      notice(`Your payout of ${money(n.amount_kobo)} is paid`, `Reference ${str(n.reference)}`, earnings);
      email('payout_sent', { amount: money(n.amount_kobo), date: ledgerDay(new Date()) });
      break;
    case 'payout_failed':
      notice('Your payout didn’t go through', 'Check your payout account in Studio → Earnings', earnings);
      email('payout_failed', { amount: money(n.amount_kobo) });
      break;
    case 'bank_account_changed':
      notice('Your payout account changed', `${str(n.bank_name)} ending ${str(n.last4)}`, earnings);
      email('bank_account_changed', {
        bank_name: str(n.bank_name),
        last4: str(n.last4),
        resume_at: day(n.resume_at),
      });
      break;
    case 'bank_document_requested':
      notice('We need a document for your payouts', firstLine(n.reason), earnings);
      email('bank_document_requested', { reason: str(n.reason) });
      break;
    case 'bank_account_rejected':
      notice('We couldn’t use your payout account', firstLine(n.reason), earnings);
      email('bank_account_rejected', { reason: str(n.reason) });
      break;

    // ─── author_notify ───
    case 'application_received': {
      notice('We got your author application', 'We’ll let you know when we’ve looked at it', studio);
      const name = l.users[str(n.user_id)]?.name ?? 'Someone';
      newWork(
        n.resend ? `${name} answered about their application` : `New author application: ${name}`,
        n.resend ? 'They sent the details we asked for.' : 'They want to publish on Arpedia.',
        id(n.application_id) ? `/applications/${str(n.application_id)}` : '/applications',
        'new_applications',
        id(n.user_id),
      );
      break;
    }
    case 'application_approved':
      typed('author_approved', {}, studio);
      email('author_approved');
      break;
    case 'application_needs_info':
      notice('We need a little more about your application', 'Open Studio to answer', studio);
      email('application_more_info');
      break;
    case 'application_rejected':
      notice('About your author application', 'Open the app to see why', studio);
      email('application_rejected');
      break;
    case 'author_suspended':
      notice('Your author account is paused', 'Open Studio to see why', studio);
      break;
    case 'application_sla':
      staff(
        'publisher',
        `${str(n.count)} author applications are waiting`,
        'Some are past the reply time.',
        'applications_waiting',
      );
      break;

    // ─── book_notify ───
    case 'book_arrived': {
      const b = str(n.book_id);
      const [state, path] =
        n.status === 'ready_for_review'
          ? ['It is ready for review.', `/books/${b}/${n.update ? 'revisions' : 'review'}`]
          : n.status === 'needs_fixes'
            ? ['It needs fixes before review.', `/books/${b}/fix`]
            : ['It is waiting for the conversion desk.', '/books/processing'];
      const author = l.books[b]?.author_id ?? null;
      const name = author ? l.users[author]?.name : null;
      newWork(
        `${n.update ? 'Book update' : 'New book'}: ${l.books[b]?.title ?? 'Untitled'}`,
        name ? `From ${name}. ${state}` : state,
        path!,
        'new_books',
        author,
      );
      break;
    }
    case 'sent_back':
      typed(
        'changes_requested',
        { book_title: book, note_first_line: 'Open Studio to see what to change' },
        studio,
      );
      email('changes_requested', { book_title: book, note: '' });
      break;
    case 'book_live': {
      typed(
        'book_approved',
        { book_title: book },
        id(n.book_id) ? { kind: 'book', id: n.book_id as string } : undefined,
      );
      email('book_approved', { book_title: book });
      const author = id(n.author_id);
      const fans = author ? (l.followers[author] ?? []).filter((u) => u !== author) : [];
      if (fans.length)
        push.push({
          type: 'author_new_book',
          user_ids: fans,
          data: {
            vars: { author: l.users[author!]?.name ?? 'An author you follow', book_title: book },
            target: { kind: 'book', id: n.book_id as string },
            actor_id: author!,
            book_id: n.book_id as string,
          },
        });
      break;
    }
    case 'book_edited': {
      // What staff changed while reviewing (flow 12 rule 35c); "Your book is live" comes on its own.
      const all = Array.isArray(n.changes) ? n.changes.filter((x) => typeof x === 'string') : [];
      const more = all.length > 3 ? ` and ${all.length - 3} more` : '';
      if (all.length)
        notice(
          `We made changes to ${book}`,
          `Before publishing: ${all.slice(0, 3).join('; ')}${more}. Questions? Write to authors@arpedia.africa.`,
          id(n.book_id) ? { kind: 'book', id: n.book_id as string } : studio,
        );
      break;
    }
    case 'book_added_by_staff':
      notice(`${book} is in your Studio`, 'Our team added it for you', studio);
      break;
    case 'chapters_ready':
      notice(
        `The chapters of ${book} are ready`,
        'Check them in Studio, then send the book for review',
        studio,
      );
      break;
    case 'rejected':
      notice(`We can’t publish ${book}`, firstLine(n.reason) || 'Open Studio to see why', studio);
      email('book_rejected', { book_title: book, note: str(n.reason) });
      break;
    case 'book_unpublished':
      notice(`${book} is no longer on Arpedia`, 'Open Studio to see why', studio);
      break;
    case 'sent_back_reminder':
      notice(`${book} is waiting for your changes`, 'Open Studio to send it back to us', studio);
      break;
    case 'screening_skipped':
      // Rule 25: a plagiarism or content-policy check could not run; the book was not blocked.
      staff(
        'operations_admin',
        'A book check was skipped',
        `${book}: the ${(Array.isArray(n.checks) ? n.checks.map(str) : [])
          .map((c) => (c === 'plagiarism' ? 'plagiarism' : 'content policy'))
          .join(
            ' and ',
          )} check could not run (the provider did not answer). Look at the book before it goes live.`,
      );
      break;
    case 'desk_job':
    case 'pipeline_late':
    case 'fast_lane_problem': {
      const subject =
        n.kind === 'desk_job'
          ? 'A book needs the conversion desk'
          : n.kind === 'pipeline_late'
            ? `A book is late in review (${str(n.status)})`
            : 'A fast-lane book has a problem';
      staff(str(n.role) || 'publisher', subject, str(n.reason ?? n.note) || `Book ${book}`);
      break;
    }

    // ─── trust_notify ───
    case 'staff_alert':
      staff(
        'moderator',
        n.late
          ? 'A report is past its reply time'
          : n.escalated
            ? 'A report was escalated to you'
            : 'A report needs a look',
        [str(n.severity), str(n.reason)].filter(Boolean).join(' · ') || 'Open Reports in the console.',
        n.severity === 'high' ? undefined : 'high_severity_reports',
      );
      break;
    case 'ticket_late': {
      // Flow 14 rule 35: one alert per sla_watch run, however many tickets went late.
      const count = Number(n.count) || 1;
      staff(
        'support',
        count === 1
          ? 'A support ticket is past its first-reply time'
          : `${count} support tickets are past their first-reply time`,
        `First replies are promised within 1 day.${n.oldest_ref ? ` Oldest: ${str(n.oldest_ref)}.` : ''} Open Support in the console.`,
      );
      break;
    }
    case 'claim_new':
      staff(
        'publisher',
        `New copyright claim on ${book}`,
        `${str(n.ref)}${n.claimant_name ? ` from ${str(n.claimant_name)}` : ''}. Open Claims in the console.`,
        'copyright_claims',
      );
      break;
    case 'claim_deadline':
      staff(
        'publisher',
        `Copyright claim ${str(n.ref)} is due ${day(n.due_at)}`,
        `The claim on ${book} needs a decision within 2 days. Open Claims in the console.`,
        'copyright_claims',
      );
      break;
    case 'system_alert':
      staff(
        'operations_admin',
        `${str(n.label) || str(n.service)} is ${n.status === 'failing' ? 'failing' : 'having problems'}`,
        `${str(n.note) || 'See Settings → Integrations.'}`,
        'system_health',
      );
      break;
    case 'finance_alert': {
      const [subject, message] = FINANCE_ALERT[str(n.alert)] ?? [
        `Payment alert: ${str(n.alert) || 'unknown'}`,
        'See Credits → Anomalies.',
      ];
      const txn = str(n.transaction_id);
      staff('finance', subject, txn ? `${message} Transaction ${txn}.` : message);
      break;
    }
    case 'export_ready': {
      // Flow 15 rule 29, to the staff member who made the export (no file or row data in the mail).
      const what = str(n.export_kind).replace(/_/g, ' ') || 'export';
      const rows = typeof n.row_count === 'number' ? n.row_count : null;
      email('staff_alert', {
        subject: `Your ${what} export is ready`,
        message:
          (rows == null ? '' : `${rows.toLocaleString('en-NG')} ${rows === 1 ? 'row' : 'rows'}. `) +
          'Download it from Exports in the console within 7 days.',
      });
      break;
    }
    case 'payout_alert':
      // Flow 13 writes its own copy (payout reminder, stuck, retrying and failed transfers).
      staff(
        'finance',
        str(n.subject) || 'Payout alert',
        str(n.message) || 'Open Royalties in the console.',
        ['payout_failed', 'transfer_stuck', 'payout_retrying'].includes(str(n.alert))
          ? 'failed_payouts'
          : undefined,
      );
      break;
    case 'sanction_notice':
      typed('moderation_notice');
      email('sanction_notice', { message: str(n.message) });
      if (id(n.action_id) && mail.length) mail[mail.length - 1]!.appeal_action = n.action_id as string;
      break;
    case 'reporter_notice':
      for (const u of ids(n.user_ids)) typed('report_actioned', {}, undefined, u);
      break;
    case 'appeal_decided':
      typed('appeal_decision');
      email('appeal_decided', { message: str(n.message) });
      break;
    case 'claim_author':
      notice(`A claim about ${book}`, 'Open Studio to answer it', studio);
      email('claim_notice', { book_title: book, message: str(n.message), due: day(n.author_due_at) });
      break;
    case 'claim_decided':
      notice(
        `The claim about ${book} is decided`,
        firstLine(n.message) || 'Open Studio to see the decision',
        studio,
      );
      email('claim_decided', { book_title: book, message: str(n.message) });
      break;
    case 'ticket_reply':
      // The reply email itself is sent by flow 14 (sendTicketReply).
      typed('ticket_reply');
      break;
    default:
      // rules_changed and live are flow 14's own; anything else has nothing to send.
      break;
  }
  return { push, mail };
}

export type SendMail = typeof sendTemplateEmail;

/**
 * A one-time verify link, or null when the address is already proven (or the account is gone).
 * Without PUBLIC_API_URL there is nowhere to point the link: local skips it, a deployed Worker
 * fails the notice so it is retried once the variable is set (preflight requires it).
 */
async function verifyLink(env: Env, db: Db, userId: string): Promise<string | null> {
  if (!env.PUBLIC_API_URL) {
    if (env.APP_ENV === 'staging' || env.APP_ENV === 'production')
      throw new Error('PUBLIC_API_URL is not set');
    console.warn('[notify] verify_email skipped: PUBLIC_API_URL is not set');
    return null;
  }
  const { data, error } = await db.rpc('issue_email_verification', { p_user: userId });
  if (error) throw error;
  if (typeof data !== 'string') return null;
  return `${env.PUBLIC_API_URL.replace(/\/+$/, '')}/v1/email-verify?t=${data}`;
}

/**
 * Flow 09 analytics (spec check 09-12): `renewal_reminder_sent` once the reminder is handed over,
 * through the flow 15 outbox like the other server events. Never fails the notice.
 */
async function reminderSent(db: Db, n: Notice) {
  try {
    const { error } = await db.from('analytics_outbox').insert({
      event: 'renewal_reminder_sent',
      distinct_id: str(n.user_id) || 'system',
      props: { source: 'server', plan: str(n.plan) || null },
    });
    if (error) throw error;
  } catch (e) {
    console.error('[notify] renewal_reminder_sent', e instanceof Error ? e.message : e);
  }
}

/** Where the decision email sends someone who can't sign in (a suspension or ban) to appeal. */
export const APPEAL_FALLBACK = 'Write to support@arpedia.africa.';

/**
 * A one-time appeal link for the decision (flow 14 rule 22), or the fallback when it can't be
 * appealed any more. Like the verify link, a deployed Worker without PUBLIC_API_URL fails the notice.
 */
async function appealLink(env: Env, db: Db, userId: string, action?: string): Promise<string> {
  if (!action) return APPEAL_FALLBACK;
  if (!env.PUBLIC_API_URL) {
    if (env.APP_ENV === 'staging' || env.APP_ENV === 'production')
      throw new Error('PUBLIC_API_URL is not set');
    return APPEAL_FALLBACK;
  }
  const { data, error } = await db.rpc('issue_appeal_link', { p_user: userId, p_action: action });
  if (error) throw error;
  if (typeof data !== 'string') return APPEAL_FALLBACK;
  return `${env.PUBLIC_API_URL.replace(/\/+$/, '')}/v1/appeal?t=${data}`;
}

async function lookup(db: Db, n: ReturnType<typeof needs>): Promise<Lookup> {
  const call = async (users: string[], books: string[], roles: string[], authors: string[]) => {
    const { data, error } = await db.rpc('notify_lookup', {
      p_users: users,
      p_books: books,
      p_roles: roles,
      p_follow_authors: authors,
    });
    if (error) throw error;
    return data as unknown as Lookup;
  };
  const l = await call(n.users, n.books, n.roles, n.followAuthors);
  const more = moreUsers(l);
  if (more.length) l.users = { ...l.users, ...(await call(more, [], [], [])).users };
  return l;
}

/** Long enough for the email service's per-second limit to pass. */
const RETRY_MS = 1200;

/**
 * Deliver a batch. Returns, per notice, whether everything it planned was handed over (pushes
 * enqueued, emails sent or skipped for a missing address). A failure leaves that notice to retry.
 */
export async function deliverNotices(
  env: Env,
  db: Db,
  notices: Notice[],
  sendMail: SendMail = sendTemplateEmail,
): Promise<boolean[]> {
  if (!notices.length) return [];
  let l: Lookup;
  try {
    l = await lookup(db, needs(notices));
  } catch (e) {
    // Retried like any failure, so the 5-try limit still applies.
    console.error('[notify] lookup', e);
    return notices.map(() => false);
  }
  const out: boolean[] = [];
  for (const n of notices) {
    try {
      const p = plan(n, l, env.ADMIN_URL);
      for (const x of p.push) {
        const { error } = await db.rpc('enqueue_push', {
          p_type: x.type,
          p_user_ids: x.user_ids,
          p_data: x.data,
        });
        if (error) throw error;
      }
      for (const m of p.mail) {
        const u = l.users[m.user_id];
        if (!u?.email) continue;
        if (m.key === 'verify_email') {
          const link = await verifyLink(env, db, m.user_id);
          if (!link) continue;
          m.vars.link = link;
        }
        if (m.key === 'sanction_notice')
          m.vars.appeal_url = await appealLink(env, db, m.user_id, m.appeal_action);
        const send = () =>
          sendMail(env, db, m.key, u.email!, { first_name: u.first_name, ...m.vars }, m.user_id);
        // New work also went to phones and the bell. One staff address that fails must not send the
        // whole notice again, to the author and to everyone else: that one is tried twice, then left.
        if (m.key === 'staff_alert' && p.push.some((x) => x.type === 'staff_alert'))
          await send()
            .catch(() => new Promise((r) => setTimeout(r, RETRY_MS)).then(send))
            .catch((e) => console.error('[notify] staff alert email', n.kind, e));
        else await send();
      }
      if (n.kind === 'renewal_reminder') await reminderSent(db, n);
      out.push(true);
    } catch (e) {
      console.error('[notify]', n.kind, e);
      out.push(false);
    }
  }
  return out;
}

/** Cron: drain user_notify, author_notify and book_notify. A message failing 5 times is dropped. */
export async function drainNotify(
  env: Env,
  db: Db = serviceDb(env),
  sendMail: SendMail = sendTemplateEmail,
): Promise<{ delivered: number; dropped: number }> {
  let delivered = 0;
  let dropped = 0;
  for (const queue of NOTIFY_QUEUES) {
    const { data, error } = await db.rpc('notify_queue_read', { p_queue: queue, p_vt: 120, p_qty: 20 });
    if (error) throw error;
    const rows = (data ?? []) as unknown as { msg_id: number; read_ct: number; message: Notice }[];
    if (!rows.length) continue;
    const ok = await deliverNotices(
      env,
      db,
      rows.map((r) => r.message),
      sendMail,
    );
    for (const [i, r] of rows.entries()) {
      const give = !ok[i] && r.read_ct >= 5;
      if (!ok[i] && !give) continue;
      if (give) {
        console.error('[notify] dropping after 5 tries', queue, r.message.kind, r.msg_id);
        dropped++;
      } else delivered++;
      const { error: de } = await db.rpc('notify_queue_done', { p_queue: queue, p_msg_id: r.msg_id });
      if (de) throw de;
    }
  }
  return { delivered, dropped };
}
