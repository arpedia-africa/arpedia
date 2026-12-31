#!/usr/bin/env node
// Smoke test staff invites end to end against the local stack and api Worker (flow 16 pass 1).
//   node tools/with-admin.mjs --api node tools/smoke-team.mjs
// Amaka (Super admin, two-step) invites a new Support person; the link opens, the invite is
// accepted with a password, the new person signs in and still owes two-step setup; Amaka then
// disables and re-enables them. Leaves the new staff row behind (db:reset clears it).
import { localEnv, passwordSession, staffSession } from './staff-session.mjs';

const api = process.argv[2] ?? process.env.API_URL ?? 'http://127.0.0.1:8787';
const env = localEnv();
const fail = (msg) => {
  console.error('FAIL', msg);
  process.exit(1);
};
const rpc = async (s, fn, body = {}) => {
  const r = await fetch(`${env.API_URL}/rest/v1/rpc/${fn}`, {
    method: 'POST',
    headers: {
      apikey: env.ANON_KEY,
      Authorization: `Bearer ${s.access_token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
  });
  return { status: r.status, body: await r.json().catch(() => null) };
};

const email = `smoke.${Date.now()}@arpedia.africa`;
const amaka = await staffSession(env, 'amaka@arpedia.africa');

const aal1 = await passwordSession(env, 'amaka@arpedia.africa');
let r = await fetch(`${api}/v1/staff-invites`, {
  method: 'POST',
  headers: { Authorization: `Bearer ${aal1.access_token}`, 'Content-Type': 'application/json' },
  body: JSON.stringify({ email, full_name: 'Smoke Test', role: 'support' }),
});
if (r.status !== 403) fail(`invite without two-step returned ${r.status}`);
console.log('ok  inviting needs two-step');

r = await fetch(`${api}/v1/staff-invites`, {
  method: 'POST',
  headers: { Authorization: `Bearer ${amaka.access_token}`, 'Content-Type': 'application/json' },
  body: JSON.stringify({ email, full_name: 'Smoke Test', role: 'support' }),
});
const sent = await r.json();
if (r.status !== 200 || !sent.link) fail(`invite returned ${r.status} ${JSON.stringify(sent)}`);
const token = sent.link.split('/invite/')[1];
console.log('ok  Super admin invites; local link returned');

r = await fetch(`${api}/v1/staff-invites/${token}`);
const inv = await r.json();
if (inv.state !== 'open' || inv.email !== email) fail(`invite lookup ${JSON.stringify(inv)}`);
console.log('ok  invite link opens');

r = await fetch(`${api}/v1/staff-invites/${token}/accept`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ password: 'short' }),
});
if (r.status !== 400) fail(`short password returned ${r.status}`);
r = await fetch(`${api}/v1/staff-invites/${token}/accept`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ password: 'a-long-staff-password' }),
});
if (r.status !== 200) fail(`accept returned ${r.status} ${await r.text()}`);
console.log('ok  accept needs 12+ characters, then creates the account');

r = await fetch(`${api}/v1/staff-invites/${token}/accept`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ password: 'a-long-staff-password' }),
});
if (r.status !== 410) fail(`second accept returned ${r.status}`);
console.log('ok  the link works once');

const fresh = await passwordSession(env, email, 'a-long-staff-password');
const ctx = (await rpc(fresh, 'get_staff_context')).body;
if (ctx?.role !== 'support' || ctx.mfa_enrolled || ctx.mfa_ok)
  fail(`new staff context ${JSON.stringify(ctx)}`);
if ((await rpc(fresh, 'has_permission', { p_permission: 'answer_support' })).body !== false)
  fail('new staff has permissions before two-step');
console.log('ok  new staff is Support, owes two-step setup, has no permissions yet');

const list = (await rpc(amaka, 'list_staff')).body;
const row = list.find((x) => x.email === email && x.kind === 'staff');
if (!row || row.mfa_on) fail('new staff missing from the Team list');
console.log('ok  Team list shows them as Not set up');

if ((await rpc(amaka, 'set_staff_status', { p_user: row.id, p_active: false })).status !== 204)
  fail('disable failed');
if ((await rpc(fresh, 'get_staff_context')).body !== null) fail('disabled staff still has a context');
if ((await rpc(amaka, 'set_staff_status', { p_user: row.id, p_active: true })).status !== 204)
  fail('enable failed');
console.log('ok  disable cuts access at once; switch on again works');

// Sign-in lockout (rule 8): only the Worker, after a real password check, counts failures.
const anonRpc = await fetch(`${env.API_URL}/rest/v1/rpc/note_staff_signin_failure`, {
  method: 'POST',
  headers: { apikey: env.ANON_KEY, 'Content-Type': 'application/json' },
  body: JSON.stringify({ p_email: email }),
});
if (anonRpc.ok) fail('anyone signed out can note sign-in failures');
const signIn = (password) =>
  fetch(`${api}/v1/staff-sign-in`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password }),
  });
r = await signIn('a-long-staff-password');
if (r.status !== 200 || !(await r.json()).refresh_token) fail(`good password returned ${r.status}`);
for (let i = 0; i < 4; i++) {
  r = await signIn('wrong-password');
  if (r.status !== 401) fail(`wrong password ${i + 1} returned ${r.status}`);
}
// The 5th wrong password already answers with the lockout (flow 01 rule 9, #72 row 25).
r = await signIn('wrong-password');
if (r.status !== 423) fail(`wrong password 5 returned ${r.status}, not the lockout`);
r = await signIn('a-long-staff-password');
if (r.status !== 423) fail(`sixth try after 5 wrong passwords returned ${r.status}`);
console.log('ok  staff sign-in: the 5th wrong password locks the email; failures only counted by the Worker');

// Password reset (rule 7), for staff with an authenticator on.
const post = async (path, body) => {
  const res = await fetch(`${api}/v1/staff-password-reset${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json().catch(() => null) };
};
const tokenOf = (link) => new URL(link).searchParams.get('token');
const authCall = (path, method, body, bearer) =>
  fetch(`${env.API_URL}/auth/v1/${path}`, {
    method,
    headers: {
      apikey: env.ANON_KEY,
      'Content-Type': 'application/json',
      ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}),
    },
    body: JSON.stringify(body),
  });

for (const other of ['nobody@example.com', 'ngozi@example.com']) {
  const no = await post('', { email: other });
  if (no.status !== 200 || no.body.link) fail(`reset for ${other} ${JSON.stringify(no)}`);
}
console.log('ok  reset sends no staff link to an unknown email or a reader');

// Why the Worker saves the password: Auth refuses a session that came from a reset link alone.
const kemi = await post('', { email: 'kemi@arpedia.africa' });
if (!kemi.body?.link) fail(`reset request returned ${JSON.stringify(kemi)}`);
const recovered = await (
  await authCall('verify', 'POST', { type: 'recovery', token_hash: tokenOf(kemi.body.link) })
).json();
if (!recovered.access_token) fail(`recovery token refused ${JSON.stringify(recovered)}`);
const direct = await authCall('user', 'PUT', { password: 'another-long-password' }, recovered.access_token);
if (direct.ok) fail('a reset link alone changed the password in Auth despite two-step');
console.log(`ok  Auth itself refuses the change without two-step (${(await direct.json()).error_code})`);

const staffEmail = 'chinedu@arpedia.africa';
const before = await passwordSession(env, staffEmail);
const asked = await post('', { email: staffEmail });
if (!asked.body?.link?.includes('/sign-in/new-password?token=')) fail(`reset link ${JSON.stringify(asked)}`);
if ((await post('', { email: staffEmail })).body.link) fail('a second reset link within a minute');
const token_hash = tokenOf(asked.body.link);
if ((await post('/complete', { token_hash, password: 'short' })).status !== 400) fail('short reset password');
const done = await post('/complete', { token_hash, password: 'a-new-staff-password' });
if (done.status !== 200 || !done.body.access_token) fail(`reset returned ${JSON.stringify(done)}`);
const after = (await rpc(done.body, 'get_staff_context')).body;
if (!after?.mfa_enrolled || after.mfa_ok) fail(`context after reset ${JSON.stringify(after)}`);
if ((await post('/complete', { token_hash, password: 'a-third-staff-password' })).status !== 410)
  fail('a reset link worked twice');
if ((await authCall('token?grant_type=refresh_token', 'POST', { refresh_token: before.refresh_token })).ok)
  fail('an older session survived the reset');
await passwordSession(env, staffEmail, 'a-new-staff-password');
console.log('ok  reset works once, ends older sessions, and still owes the two-step code');
