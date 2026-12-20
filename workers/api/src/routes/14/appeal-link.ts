import { Hono } from 'hono';
import { serviceDb } from '../../db';
import type { AppEnv } from '../../env';
import { page } from '../15/email-verify';

// Flow 14 rule 22 (spec check 14-20): "A suspended reader can still open a link to appeal."
//   GET  /v1/appeal?t=<token>          the decision and a box for the reader's side (no sign-in)
//   POST /v1/appeal  t=<token>&text=…  appeal_by_link → the appeal goes to the moderation queue
// Public: the token from the decision email is the proof. It works for that decision, once,
// within the 14-day window; only its hash is stored.

const appeal = new Hono<AppEnv>();

const TOKEN = /^[0-9a-f]{48}$/;
const MAX = 1000;

const esc = (s: string) =>
  s.replace(
    /[&<>"']/g,
    (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]!,
  );

const day = (iso: string) =>
  new Date(iso).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'Africa/Lagos' });

const WHAT: Record<string, string> = {
  remove: 'We removed something you posted.',
  mark_spoiler: 'We marked something you posted as a spoiler.',
  warn: 'We gave your account a warning.',
  mute: 'We muted your account for a while.',
  suspend: 'We suspended your account.',
  ban: 'We closed your account.',
};

const broken = () =>
  page(
    'This link doesn’t work',
    'Open the newest email we sent you about this decision, or write to support@arpedia.africa.',
  );
const used = () =>
  page(
    'We already have your appeal',
    'Someone who didn’t make the first decision will look at it and email you.',
  );
const closed = () =>
  page(
    'This appeal has closed',
    'Appeals are open for 14 days after a decision. Write to support@arpedia.africa if you need help.',
  );

function form(t: string, note = '', text = '') {
  return `<form method="post"><input type="hidden" name="t" value="${t}">
<label for="text" style="position:absolute;left:-9999px">Your appeal</label>
<textarea id="text" name="text" maxlength="${MAX}" required placeholder="Tell us what happened and why you think we got it wrong.">${esc(text)}</textarea>
${note ? `<p role="alert">${esc(note)}</p>` : ''}<button type="submit">Send appeal</button></form>`;
}

appeal.get('/', async (c) => {
  const t = c.req.query('t') ?? '';
  if (!TOKEN.test(t)) return c.html(broken(), 400);
  const { data, error } = await serviceDb(c.env).rpc('appeal_link_info', { p_token: t });
  if (error) throw new Error(`appeal_link_info failed: ${error.message}`);
  const info = data as { state: string; action?: string; ends_at?: string | null };
  if (info.state === 'used') return c.html(used());
  if (info.state === 'expired') return c.html(closed(), 410);
  if (info.state !== 'open') return c.html(broken(), 400);
  const what = WHAT[info.action ?? ''] ?? 'We made a decision about your account.';
  const until = info.action === 'suspend' && info.ends_at ? ` It ends on ${day(info.ends_at)}.` : '';
  c.header('Cache-Control', 'no-store');
  return c.html(
    page(
      'Appeal this decision',
      `${what}${until} If you think we got it wrong, tell us why. Someone who didn’t make the first decision will look at it within 3 days.`,
      form(t),
    ),
  );
});

appeal.post('/', async (c) => {
  const body = await c.req.parseBody().catch(() => ({}) as Record<string, unknown>);
  const t = typeof body.t === 'string' ? body.t : '';
  const text = typeof body.text === 'string' ? body.text.trim() : '';
  if (!TOKEN.test(t)) return c.html(broken(), 400);
  if (!text || text.length > MAX)
    return c.html(
      page(
        'Appeal this decision',
        'If you think we got it wrong, tell us why.',
        form(
          t,
          text ? `Please keep it under ${MAX} characters.` : 'Write a few words first.',
          text.slice(0, MAX),
        ),
      ),
      400,
    );
  const { error } = await serviceDb(c.env).rpc('appeal_by_link', { p_token: t, p_text: text });
  if (!error)
    return c.html(
      page(
        'We got your appeal',
        'Someone who didn’t make the first decision will look at it and email you within 3 days.',
      ),
    );
  if (error.message === 'link_used' || error.message === 'already_appealed') return c.html(used(), 409);
  if (error.message === 'appeal_window_closed') return c.html(closed(), 410);
  if (error.message === 'invalid_link' || error.message === 'not_found') return c.html(broken(), 400);
  throw new Error(`appeal_by_link failed: ${error.message}`);
});

export default appeal;
