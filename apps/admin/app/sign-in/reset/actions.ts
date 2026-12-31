'use server';

import { redirect } from 'next/navigation';
import { getStaff, STAFF_PASSWORD_MIN } from '@/lib/staff';
import { serverSupabase } from '@/lib/supabase/server';

const OFFLINE = "That didn't go through. Check your connection and try again.";

/** The api Worker emails the link and saves the password (its route file says why). */
const post = (path: string, body: object) =>
  fetch(`${process.env.ARPEDIA_API_URL ?? 'http://127.0.0.1:8787'}/v1/staff-password-reset${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  }).catch(() => null);

export interface ResetState {
  sentTo?: string;
  error?: string;
}

/** s-signin-reset: the same reply for every email, so nobody can probe for staff accounts (rule 7). */
export async function sendReset(_prev: ResetState, form: FormData): Promise<ResetState> {
  const email = String(form.get('email') ?? '').trim().toLowerCase();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return { error: 'Enter your work email.' };
  const r = await post('', { email });
  // The Worker answers before it looks the email up, so a failure here says nothing about the account.
  if (!r?.ok) return { error: OFFLINE };
  return { sentTo: email };
}

export interface NewPasswordState {
  error?: string;
}

/** New password from the reset link: 12+ characters, other sessions end, two-step still follows. */
export async function setNewPassword(_prev: NewPasswordState, form: FormData): Promise<NewPasswordState> {
  const password = String(form.get('password') ?? '');
  if (password.length < STAFF_PASSWORD_MIN) return { error: `Use at least ${STAFF_PASSWORD_MIN} characters.` };
  const r = await post('/complete', { token_hash: String(form.get('token') ?? ''), password });
  if (!r) return { error: OFFLINE };
  const body = (await r.json().catch(() => ({}))) as {
    access_token?: string | null;
    refresh_token?: string | null;
    error?: string;
  };
  if (r.status === 410) redirect('/sign-in/reset?error=expired');
  if (body.error === 'weak_password') return { error: 'Choose a different password.' };
  if (body.error === 'password_not_saved')
    return { error: "Your password didn't save and this link is used up. Go back to sign in and ask for a new one." };
  if (!r.ok) return { error: OFFLINE };
  if (!body.access_token || !body.refresh_token) redirect('/sign-in');

  const supabase = await serverSupabase();
  const { error } = await supabase.auth.setSession({
    access_token: body.access_token,
    refresh_token: body.refresh_token,
  });
  const staff = error ? null : await getStaff();
  if (!staff) redirect('/sign-in');
  // A reset also ends the "too many tries" lockout (rule 8), as a good sign-in does.
  await supabase.rpc('clear_staff_signin_failures');
  redirect(staff.mfaEnrolled ? '/sign-in/two-step' : '/sign-in/two-step/setup');
}
