import { Hono, type Context } from 'hono';
import { serviceDb } from '../../db';
import type { AppEnv, Env } from '../../env';
import { mailFrom } from '../../lib/mail-from';

// Flow 16 rule 7: staff password reset.
//   POST /v1/staff-password-reset {email}                          → {ok: true} for every email
//   POST /v1/staff-password-reset/complete {token_hash, password}  → {access_token, refresh_token}
//     400 {error: 'password_too_short' | 'weak_password'}
//     410 {error: 'expired'}  used, older than 30 minutes, or not an active staff account
//     500 {error: 'password_not_saved'}  the link is used up: ask for a new one
// The Worker sends the link itself instead of using Supabase's reset email, because:
// - that email only works in the browser that asked for it (PKCE) and only when the project's Site
//   URL and redirect list are right; this link opens on any device;
// - Supabase refuses a password change from a session without two-step once an authenticator is on,
//   and a reset link always gives such a session. Here the used link is the proof, and the service
//   role saves the password. The console still asks for the two-step code before showing any page.
// The link opens a form and is only used up when the form is sent, so mail scanners can't spend it.

const PASSWORD_MIN = 12;
/** One email a minute per account. */
const RESEND_MS = 60_000;

const reset = new Hono<AppEnv>();

async function sendEmail(env: Env, to: string, link: string) {
  if (!env.RESEND_API_KEY) {
    console.log(`[staff-password-reset] ${to}: ${link}`);
    return;
  }
  const r = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      ...mailFrom(env, 'Arpedia Admin <admin@arpedia.africa>'),
      to,
      subject: 'Reset your Arpedia Admin password',
      text:
        `Hi,\n\nChoose a new password for the Arpedia staff console here:\n${link}\n\n` +
        `The link works once and expires in 30 minutes. You'll still need your two-step code to sign in.\n\n` +
        `If you didn't ask for this, ignore this email. Your password stays the same.`,
    }),
  });
  if (!r.ok) throw new Error(`reset email failed: ${r.status}`);
}

/** Emails a link if this is an active staff account; returns the link, or null when none was sent. */
async function sendLink(env: Env, email: string): Promise<string | null> {
  const db = serviceDb(env);
  const { data: id, error: findError } = await db.rpc('worker_user_by_email', { p_email: email });
  if (findError) throw new Error(`worker_user_by_email failed: ${findError.message}`);
  if (!id) return null;
  const { data: staff, error: staffError } = await db
    .from('staff_roles')
    .select('user_id')
    .eq('user_id', id)
    .eq('active', true)
    .maybeSingle();
  if (staffError) throw new Error(`staff_roles failed: ${staffError.message}`);
  if (!staff) return null;
  const { data: found, error: userError } = await db.auth.admin.getUserById(id);
  if (userError) throw new Error(`getUserById failed: ${userError.message}`);
  const last = found.user.recovery_sent_at;
  if (last && Date.now() - Date.parse(last) < RESEND_MS) return null;

  const { data, error } = await db.auth.admin.generateLink({ type: 'recovery', email });
  if (error) throw new Error(`generateLink failed: ${error.message}`);
  const link = `${env.ADMIN_URL ?? 'http://localhost:3000'}/sign-in/new-password?token=${data.properties.hashed_token}`;
  await sendEmail(env, email, link);
  return link;
}

reset.post('/', async (c: Context<AppEnv>) => {
  const body = await c.req.json<{ email?: unknown }>().catch(() => ({}) as { email?: unknown });
  const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
  // Off the local stack a missing ADMIN_URL would email a dead localhost link.
  if (!c.env.ADMIN_URL && c.env.APP_ENV !== 'local') throw new Error('ADMIN_URL is not set');
  if (!email || email.length > 320) return c.json({ ok: true });
  // Only on the local stack, so tests and the developer can open the link without email.
  if (c.env.APP_ENV === 'local') return c.json({ ok: true, link: await sendLink(c.env, email) });
  // After the answer, so neither its content nor its timing tells who is staff.
  c.executionCtx.waitUntil(sendLink(c.env, email).catch((e) => console.error(e)));
  return c.json({ ok: true });
});

reset.post('/complete', async (c) => {
  const body = await c.req
    .json<{ token_hash?: unknown; password?: unknown }>()
    .catch(() => ({}) as { token_hash?: unknown; password?: unknown });
  const token = typeof body.token_hash === 'string' ? body.token_hash : '';
  const password = typeof body.password === 'string' ? body.password : '';
  if (password.length < PASSWORD_MIN) return c.json({ error: 'password_too_short' }, 400);
  if (password.length > 200) return c.json({ error: 'weak_password' }, 400);
  if (!token || token.length > 200) return c.json({ error: 'expired' }, 410);

  // `link` becomes the person's own session once the token is checked; `db` stays the service role.
  const link = serviceDb(c.env);
  const db = serviceDb(c.env);
  const { data, error } = await link.auth.verifyOtp({ type: 'recovery', token_hash: token });
  if (error || !data.session || !data.user) {
    if (error && (error.status ?? 500) >= 500) throw new Error(`verifyOtp failed: ${error.message}`);
    return c.json({ error: 'expired' }, 410);
  }
  const { data: staff, error: staffError } = await db
    .from('staff_roles')
    .select('user_id')
    .eq('user_id', data.user.id)
    .eq('active', true)
    .maybeSingle();
  if (staffError) throw new Error(`staff_roles failed: ${staffError.message}`);
  // Supabase's own limit is the readers' 60 minutes; staff links live 30.
  const { data: fresh } = await link.rpc('staff_reset_link_fresh');
  if (!staff || fresh !== true) {
    await db.auth.admin.signOut(data.session.access_token, 'local');
    return c.json({ error: 'expired' }, 410);
  }

  const { error: saveError } = await db.auth.admin.updateUserById(data.user.id, { password });
  if (saveError) {
    await db.auth.admin.signOut(data.session.access_token, 'local');
    console.error(`staff reset: password not saved: ${saveError.message}`);
    return c.json({ error: 'password_not_saved' }, 500);
  }
  // Every session ends, including the link's own; then a fresh one for this browser.
  const { error: outError } = await db.auth.admin.signOut(data.session.access_token, 'global');
  if (outError) console.error(`staff reset: sign out everywhere failed: ${outError.message}`);
  const { data: signedIn, error: signInError } = await serviceDb(c.env).auth.signInWithPassword({
    email: data.user.email!,
    password,
  });
  // The new password is live, so the person can still sign in by hand.
  if (signInError || !signedIn.session) return c.json({ access_token: null, refresh_token: null });
  return c.json({
    access_token: signedIn.session.access_token,
    refresh_token: signedIn.session.refresh_token,
  });
});

export default reset;
