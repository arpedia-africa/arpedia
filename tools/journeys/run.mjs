#!/usr/bin/env node
// Flow 17 whole-app check (rules 10 and 11): run Maestro journeys on the release build with a fresh
// `pnpm db:reset` before each journey and width. A journey is a list of steps: Maestro files, and node
// helpers for the staff parts (tools/journeys/staff.mjs calls the same RPCs as the staff user).
// After each journey the money check (tools/journeys/money-check.mjs) must pass.
//   node tools/journeys/run.mjs reader [community …] [--widths 375,320] [--serial emulator-5554]
//   node tools/journeys/run.mjs --existing 03-unlock [--widths 375]   (any flow's own Maestro file)
//   node tools/journeys/run.mjs all
// Needs: local Supabase, `pnpm dev:workers`, the release app built after `node tools/dev-vars.mjs --phone`,
// and `adb reverse` for 55321, 8787 and 8788. Screenshots: .shots/journeys/<journey>/<width>/.
import { execFileSync, execSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, utimesSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '../..');
const maestroDir = join(root, 'apps/mobile/.maestro');
const varsFile = join(root, '.shots/journeys/vars.json');
const args = process.argv.slice(2);
const opt = (name, def) => {
  const i = args.indexOf(name);
  return i >= 0 ? args.splice(i, 2)[1] : def;
};
const serial = opt('--serial', process.env.ANDROID_SERIAL ?? 'emulator-5554');
const widths = opt('--widths', '375,320').split(',');
const existing = args.includes('--existing');
const names = args.filter((a) => !a.startsWith('--'));

const m = (file) => ({ maestro: file });
const staff = (...a) => ({ node: ['tools/journeys/staff.mjs', ...a] });
export const JOURNEYS = {
  reader: [m('17-reader.yaml')],
  payg: [m('17-payg.yaml'), staff('check-undo', 'ngozi@example.com')],
  community: [m('17-community.yaml'), staff('check-report', 'ngozi@example.com')],
  author: [
    staff('book-files'),
    m('17-author-apply.yaml'),
    staff('approve-author', 'journey.author@example.com'),
    m('17-author-upload.yaml'),
    staff('publish-book', 'journey.author@example.com'),
    m('17-author-sale.yaml'),
  ],
  account: [m('17-account.yaml'), staff('check-deleted', 'ngozi@example.com')],
};

const locks = join(homedir(), 'projects/arpedia-locks');
function heartbeat() {
  const now = new Date();
  for (const l of ['db.lock', `dev-${serial}.lock`]) {
    if (existsSync(join(locks, l))) utimesSync(join(locks, l), now, now);
  }
}

function sh(cmd, argv) {
  heartbeat();
  console.log(`\n▶ ${cmd} ${argv.join(' ')}`);
  execFileSync(cmd, argv, { cwd: root, stdio: 'inherit', shell: process.platform === 'win32' });
  heartbeat();
}

/** Waits (up to 90 s) until the local REST API answers again after `db:reset`. */
function restReady() {
  const devNull = process.platform === 'win32' ? 'NUL' : '/dev/null';
  // The anon key from the api Worker's .dev.vars (local stack only): without it the gateway answers
  // 401 before the request reaches the database, which says nothing about readiness.
  const vars = join(root, 'workers/api/.dev.vars');
  const anon = existsSync(vars)
    ? (readFileSync(vars, 'utf8')
        .match(/^SUPABASE_ANON_KEY=(.+)$/m)?.[1]
        ?.trim() ?? '')
    : '';
  const url = 'http://127.0.0.1:55321/rest/v1/genres?select=id&limit=1';
  for (let i = 0; i < 45; i++) {
    let code = '000';
    try {
      code = execSync(`curl -s -m 5 -o ${devNull} -w "%{http_code}" -H "apikey: ${anon}" "${url}"`, {
        encoding: 'utf8',
      }).trim();
    } catch {
      // not up yet
    }
    if (!['000', '502', '503'].includes(code)) return;
    execSync(process.platform === 'win32' ? 'ping -n 3 127.0.0.1 > NUL' : 'sleep 2');
  }
  console.error('⚠ the local REST API still answers 503 after 90 s; seeding may fail');
}

/** The local api and chat Workers must answer, or every step fails in confusing ways. */
function workersUp() {
  for (const port of [8787, 8788]) {
    try {
      execSync(
        `curl -s -m 10 -o ${process.platform === 'win32' ? 'NUL' : '/dev/null'} http://127.0.0.1:${port}/`,
      );
    } catch {
      return false;
    }
  }
  return true;
}

function runJourney(name, steps) {
  let ok = true;
  for (const w of widths) {
    console.log(`\n══ ${name} at ${w}dp ══`);
    if (!workersUp()) {
      console.error('✗ the local Workers are not answering on 8787/8788: start `pnpm dev:workers`');
      return false;
    }
    sh('pnpm', ['db:reset']);
    // After a reset the REST API answers 503 for a few seconds while it reconnects; on slow machines
    // (hosted CI) seeding then failed. Wait until it serves requests again.
    restReady();
    // Seal the seed books into the api Worker's local R2 (the reader needs real chapter files).
    sh('node', ['tools/seed-reader-files.mjs']);
    // Staff checks look only at rows the journey wrote (seed rows are older).
    process.env.JOURNEY_START = new Date().toISOString();
    rmSync(varsFile, { force: true });
    try {
      for (const step of steps) {
        if (step.maestro) {
          const out = join(root, '.shots/journeys', name, w);
          mkdirSync(out, { recursive: true });
          // Values an earlier staff step wrote (the published book's id, price and naira).
          const vars = existsSync(varsFile) ? JSON.parse(readFileSync(varsFile, 'utf8')) : {};
          const argv = [
            'tools/maestro-widths.mjs',
            join(maestroDir, step.maestro),
            w,
            '--serial',
            serial,
            `--test-output-dir=${out}`,
            ...Object.entries(vars).map(([k, v]) => `--env=${k}=${v}`),
          ];
          const started = Date.now();
          try {
            sh('node', argv);
          } catch (e) {
            // On hosted emulators Maestro sometimes stops before its first command (driver not ready,
            // 07-rooms on 2 Dec). No app check can fail that fast (the first one waits 90 s), so
            // run the file once more. Any later failure is real and is not retried.
            if (Date.now() - started > 20_000) throw e;
            console.log('↻ Maestro stopped before running a step; trying once more');
            sh('node', argv);
          }
        } else {
          sh('node', step.node);
        }
      }
      if (!existing) sh('node', ['tools/journeys/money-check.mjs']);
      console.log(`✓ ${name} at ${w}dp`);
    } catch {
      ok = false;
      console.error(`✗ ${name} at ${w}dp`);
    }
  }
  return ok;
}

if (!names.length) {
  console.error('usage: node tools/journeys/run.mjs <journey|all> … | --existing <flow> …');
  process.exit(1);
}
execSync(`adb -s ${serial} shell input keyevent KEYCODE_WAKEUP`);
execSync(`adb -s ${serial} shell svc power stayon true`);
// The release app talks to 127.0.0.1 (dev-vars --phone); a restarted emulator forgets the reverses.
for (const port of [55321, 8787, 8788]) execSync(`adb -s ${serial} reverse tcp:${port} tcp:${port}`);
const list = existing
  ? names.map((n) => [n, [m(n.endsWith('.yaml') ? n : `${n}.yaml`)]])
  : (names[0] === 'all' ? Object.keys(JOURNEYS) : names).map((n) => {
      if (!JOURNEYS[n]) throw new Error(`Unknown journey ${n}`);
      return [n, JOURNEYS[n]];
    });
const failed = list.filter(([n, steps]) => !runJourney(n, steps)).map(([n]) => n);
console.log(failed.length ? `\nFailed: ${failed.join(', ')}` : '\nAll passed');
process.exit(failed.length ? 1 : 0);
