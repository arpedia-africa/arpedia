// Drives the built reader page (packages/reader/dist) in desktop Chrome with real touch events and a
// sealed test book, playing the app's half of the bridge. Checks the gestures (flow 04 rules 20, 22,
// 28–31, 54) without a phone:
//   node tools/reader-lab.mjs                 all checks at once, screenshots in .shots/reader-lab/
//   node tools/reader-lab.mjs --part <name>   one part: pictures, pages, scroll, chapters, paid
//   node tools/reader-lab.mjs --time [html]   time from page start to the first page of text
import { build } from 'esbuild';
import { execFile, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { crc32, deflateSync } from 'node:zlib';

const root = resolve(import.meta.dirname, '..');
const out = join(root, '.shots/reader-lab');
mkdirSync(out, { recursive: true });
const tmp = mkdtempSync(join(tmpdir(), 'reader-lab-'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const args = process.argv.slice(2);

// Every part has a browser of its own; three run side by side, more slow each other down.
const PARTS = ['chapters', 'paid', 'pictures', 'pages', 'scroll'];
const run = (p) =>
  new Promise((done) =>
    execFile(process.execPath, [import.meta.filename, '--part', p], (e, stdout, stderr) => {
      console.log(`── ${p}\n${stdout}${stderr}`.trimEnd());
      done(e ? 1 : 0);
    }),
  );
if (!args.length) {
  const queue = [...PARTS];
  let bad = 0;
  await Promise.all(
    [1, 2, 3].map(async () => {
      for (let p; (p = queue.shift());) bad += await run(p);
    }),
  );
  console.log(bad ? `${bad} of ${PARTS.length} parts failed` : 'all parts passed');
  process.exit(bad ? 1 : 0);
}
const part = args[0] === '--part' ? args[1] : null;
if (part && !PARTS.includes(part)) throw new Error(`no part ${part}: ${PARTS.join(', ')}`);

// ─── The book: sealed and opened again with the pipeline's own code ─────────
await build({
  stdin: {
    contents: `export { sealBook } from '@arpedia/convert'; export * from '@arpedia/core/seal';`,
    resolveDir: join(root, 'workers/api'),
  },
  bundle: true,
  platform: 'node',
  format: 'esm',
  outfile: join(tmp, 'book.mjs'),
  logLevel: 'error',
  alias: { '@arpedia/core/seal': join(root, 'packages/core/src/seal.ts') },
});
const lib = await import(pathToFileURL(join(tmp, 'book.mjs')).href);
const WORDS =
  'the river kept its own time and nobody in Ọ̀yọ́ hurried it when Adaeze came down to the bank with her basket of cloth she could hear drums from the far side and children counting “one, two, three” before they jumped'.split(
    ' ',
  );
const REV = '12000000-0000-4000-8000-0000000000a1';
const BOOK = '12000000-0000-4000-9000-0000000000a1';
let seed = 7;
const pick = (n) => (seed = (seed * 48271) % 2147483647) % n;
let before = 0;
/** A plain grey picture, w × h. */
const png = (w, h) => {
  const part = (type, data) => {
    const b = Buffer.concat([Buffer.from(type), data]);
    const n = Buffer.alloc(4);
    const crc = Buffer.alloc(4);
    n.writeUInt32BE(data.length);
    crc.writeUInt32BE(crc32(b));
    return Buffer.concat([n, b, crc]);
  };
  const head = Buffer.alloc(13);
  head.writeUInt32BE(w, 0);
  head.writeUInt32BE(h, 4);
  head[8] = 8; // 8-bit grey
  const rows = Buffer.concat(
    Array.from({ length: h }, () => Buffer.concat([Buffer.from([0]), Buffer.alloc(w, 160)])),
  );
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    part('IHDR', head),
    part('IDAT', deflateSync(rows)),
    part('IEND', Buffer.alloc(0)),
  ]);
};
const chapters = ['The river', 'Market day', 'What the drums said', 'Home'].map((title, i) => {
  const blocks = Array.from({ length: 14 }, (_, p) => {
    const n = 30 + pick(60);
    const text = Array.from({ length: n }, () => WORDS[pick(WORDS.length)]).join(' ') + '.';
    const html =
      p === 2 ? `<p>${text.replace(/(\S+) (\S+)/, '<em>$1</em> <strong>$2</strong>')}</p>` : `<p>${text}</p>`;
    return { html, text, words: n };
  });
  // Two pictures early in the third chapter.
  if (i === 2)
    for (const [n, at] of [
      [1, 1],
      [2, 3],
    ])
      blocks.splice(at, 0, {
        html: `<figure><img src="pic${n}.png" alt=""/></figure>`,
        text: '',
        words: 0,
        images: [{ path: `pic${n}.png` }],
      });
  const words = blocks.reduce((a, b) => a + b.words, 0);
  const c = {
    title,
    titled: true,
    kind: 'chapter',
    parentOrd: null,
    front: null,
    blocks,
    words,
    wordsBefore: before,
    imagePages: 0,
    pages: words / 250,
    priceCredits: i === 3 ? 4 : 0,
  };
  before += words;
  return c;
});
const master = lib.newKey();
const sealed = await lib.sealBook({
  bookId: BOOK,
  revisionId: REV,
  title: 'The river',
  chapters,
  images: { 'pic1.png': new Uint8Array(png(300, 200)), 'pic2.png': new Uint8Array(png(300, 120)) },
  preview: { chapter: 0, paragraph: 2, words: 150, percent: 10, freeThrough: -1 },
  price: 4,
  pages: 12,
  masterKey: master,
});
const keys = new Map();
const unb64 = (s) => Uint8Array.from(Buffer.from(s, 'base64'));
for (const k of sealed.keys)
  keys.set(
    k.chapter_uid,
    await lib.unwrapKey(master, unb64(k.wrapped_key), lib.keyLabel(REV, k.chapter_uid)),
  );
const files = {};
for (const [path, bytes] of Object.entries(sealed.files)) {
  if (path === 'manifest.json') continue;
  for (const k of keys.values()) {
    const plain = await lib.openFile(k, bytes, lib.chapterAad(REV, path)).catch(() => null);
    if (plain) files[path] = Buffer.from(plain).toString('base64');
  }
}
const uid = sealed.manifest.chapters.map((c) => c.chapter_uid);

// ─── The app's half of the bridge, inside the page ──────────────────────────
const native = (o) => `(() => {
  const files = ${JSON.stringify(files)};
  const manifest = ${JSON.stringify(sealed.manifest)};
  const o = ${JSON.stringify(o)};
  const lab = (window.__lab = { log: [], held: [], t0: performance.now(), ready: null, charge: 0, access: o.access });
  lab.send = (m) => window.postMessage(JSON.stringify({ v: 1, ...m }), '*');
  lab.arrive = () => { o.hold = false; lab.held.splice(0).forEach((f) => f()); };
  lab.last = (t) => [...lab.log].reverse().find((m) => m.type === t);
  lab.count = (t) => lab.log.filter((m) => m.type === t).length;
  window.ReactNativeWebView = { postMessage(raw) {
    const m = JSON.parse(raw);
    lab.log.push(m);
    if (m.type === 'ready') lab.send({ type: 'open', payload: { manifest, access: lab.access, start: o.start ?? {},
      settings: o.settings, annotations: [], gate_room: o.room ?? { preview: 0, chapter: 0 } } });
    if (m.type === 'resource.request') {
      let p = m.payload.path;
      const c = /^c(\\d+)\\.full/.exec(p);
      if (c && lab.access[manifest.chapters[c[1]].chapter_uid] === 'locked') p = manifest.chapters[c[1]].free_file ?? p;
      (lab.asked ??= []).push(p);
      // o.lost: this chapter is not on the phone and there is no connection.
      const answer = () => o.lost && p.startsWith(o.lost) ? lab.send({ type: 'resource.response', reply_to: m.id, payload: { error: 'offline' } }) : lab.send({ type: 'resource.response', reply_to: m.id, payload: files[p] ? { bytes_b64: files[p] } : { error: 'missing' } });
      // o.hold: pictures come over a weak connection, only once the lab lets them.
      if (o.hold && p.startsWith('img/')) lab.held.push(answer);
      else answer();
    }
    if (m.type === 'relocate') lab.ready ??= performance.now() - lab.t0;
    if (m.type === 'advance.request') {
      lab.charge++;
      lab.send({ type: 'advance.decision', reply_to: m.id, payload: { allow: false, reason: 'lab' } });
    }
  } };
})()`;
const settings = {
  font_size: 17,
  font: 'literata',
  line_spacing: 1.6,
  layout: 'pages',
  theme: 'light',
  highlight_color: 'yellow',
  auto_unlock: true,
};
const open3 = Object.fromEntries(uid.map((u, i) => [u, i === 3 ? 'locked' : 'open']));

// ─── Chrome ─────────────────────────────────────────────────────────────────
const CHROME = [
  process.env.CHROME,
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  '/usr/bin/google-chrome',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
].find((p) => p && existsSync(p));
const htmlOf = (file) => {
  const src = readFileSync(file, 'utf8');
  if (!file.endsWith('.ts')) return src;
  return JSON.parse(/export const readerHtml: string = (".*");/.exec(src)[1]);
};
let html = '';
const server = createServer((_q, r) => {
  r.setHeader('content-type', 'text/html; charset=utf-8');
  r.end(html);
}).listen(0, '127.0.0.1');
await new Promise((r) => server.once('listening', r));
const url = `http://127.0.0.1:${server.address().port}/`;

// Chrome picks a free port itself (parts run side by side) and writes it in its profile.
const profile = join(tmp, 'p');
const chrome = spawn(
  CHROME,
  [
    '--headless=new',
    '--hide-scrollbars',
    '--remote-debugging-port=0',
    '--no-first-run',
    '--no-proxy-server',
    '--disable-background-networking',
    `--user-data-dir=${profile}`,
    'about:blank',
  ],
  { stdio: 'ignore' },
);
/** Closes the browser itself: on Windows the process started above has already handed over to another. */
async function quit() {
  const said = join(profile, 'DevToolsActivePort');
  if (existsSync(said)) {
    const [port, path] = readFileSync(said, 'utf8').split('\n');
    await new Promise((done) => {
      const b = new WebSocket(`ws://127.0.0.1:${port}${path}`);
      b.addEventListener('open', () => b.send('{"id":1,"method":"Browser.close"}'));
      b.addEventListener('close', done);
      b.addEventListener('error', done);
      setTimeout(done, 5000);
    });
  }
  chrome.kill();
}
let page;
for (let i = 0; i < 100 && !page; i++) {
  await sleep(150);
  const said = join(profile, 'DevToolsActivePort');
  if (!existsSync(said)) continue;
  const port = readFileSync(said, 'utf8').split('\n')[0];
  page = await fetch(`http://127.0.0.1:${port}/json/list`)
    .then((r) => r.json())
    .then((l) => l.find((t) => t.type === 'page'))
    .catch(() => null);
}
const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((r) => ws.addEventListener('open', r, { once: true }));
let id = 0;
const waiting = new Map();
const thrown = [];
ws.addEventListener('message', (e) => {
  const m = JSON.parse(e.data);
  if (m.id) waiting.get(m.id)?.(m);
  else if (m.method === 'Runtime.exceptionThrown')
    thrown.push(m.params.exceptionDetails.exception?.description ?? m.params.exceptionDetails.text);
});
const cdp = (method, params = {}) =>
  new Promise((r, stuck) => {
    const mine = ++id;
    const late = setTimeout(
      () => stuck(new Error(`no answer in 15 s: ${method} ${JSON.stringify(params).slice(0, 200)}`)),
      15000,
    );
    waiting.set(mine, (m) => {
      clearTimeout(late);
      waiting.delete(mine);
      r(m);
    });
    ws.send(JSON.stringify({ id: mine, method, params }));
  });
// A part that breaks off still closes its browser.
process.on('uncaughtException', async (e) => {
  console.log(`FAIL ${e.stack}`);
  await quit();
  process.exit(1);
});
const js = async (expression) => {
  const r = await cdp('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
  if (r.result?.exceptionDetails) throw new Error(r.result.exceptionDetails.exception?.description);
  return r.result?.result?.value;
};
const until = async (x, ms = 8000) => {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(40)) if (await js(x)) return true;
  return false;
};
const W = 375;
const H = 640;
await cdp('Page.enable');
await cdp('Runtime.enable');
await cdp('Emulation.setDeviceMetricsOverride', { width: W, height: H, deviceScaleFactor: 2, mobile: true });
await cdp('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 2 });
const shot = async (name) => {
  const r = await cdp('Page.captureScreenshot', { format: 'png' });
  writeFileSync(join(out, `${name}.png`), Buffer.from(r.result.data, 'base64'));
};
let script;
async function openBook(o = {}) {
  if (script) await cdp('Page.removeScriptToEvaluateOnNewDocument', { identifier: script });
  const source = native({ access: open3, ...o, settings: { ...settings, ...o.settings } });
  script = (await cdp('Page.addScriptToEvaluateOnNewDocument', { source: `if (window === top) ${source}` }))
    .result.identifier;
  await cdp('Page.navigate', { url });
  await until(`!!window.__lab?.ready`, 20000);
  await sleep(350);
}
const touch = (type, x, y) =>
  cdp('Input.dispatchTouchEvent', { type, touchPoints: x === undefined ? [] : [{ x, y }] });
/** Chrome drops a touch that a busy page answers too slowly, so the finger waits until it is idle. */
const idle = () =>
  js(
    `new Promise((r) => requestIdleCallback(() => requestAnimationFrame(() => requestIdleCallback(() => r(true), { timeout: 2000 })), { timeout: 2000 }))`,
  );
/** Finger down, an optional hold, along the points, up. */
async function draw(points, { hold = 0, step = 12, gap = 12, rest = 0 } = {}) {
  let [x, y] = points[0];
  await idle();
  await touch('touchStart', x, y);
  if (hold) await sleep(hold);
  for (const [tx, ty] of points.slice(1)) {
    const n = Math.max(1, Math.ceil(Math.hypot(tx - x, ty - y) / step));
    for (let i = 1; i <= n; i++) {
      await touch('touchMove', x + ((tx - x) * i) / n, y + ((ty - y) * i) / n);
      await sleep(gap);
    }
    [x, y] = [tx, ty];
  }
  if (rest) await sleep(rest);
  await touch('touchEnd');
  await sleep(450);
}
const last = (t) => js(`window.__lab.last(${JSON.stringify(t)})?.payload ?? null`);
const count = (t) => js(`window.__lab.count(${JSON.stringify(t)})`);
const at = () => js('window.__arp.page');

// ─── Timing ─────────────────────────────────────────────────────────────────
async function close(code) {
  await quit();
  ws.close();
  server.close();
  await sleep(300);
  try {
    rmSync(tmp, { recursive: true, force: true });
  } catch {
    // Chrome still holds its profile: the system temp folder is cleaned later.
  }
  process.exit(code);
}
if (args[0] === '--time') {
  html = htmlOf(args[1] ?? join(root, 'packages/reader/dist/reader-html.ts'));
  await cdp('Emulation.setCPUThrottlingRate', { rate: 6 }); // about a mid-range phone
  const ms = [];
  for (let i = 0; i < 9; i++) {
    await openBook();
    ms.push(Math.round(await js('window.__lab.ready')));
  }
  ms.sort((a, b) => a - b);
  console.log(
    `page ${(html.length / 1024).toFixed(0)} KB · first text, median of 9: ${ms[4]} ms (${ms[0]}–${ms[8]})`,
  );
  await close(0);
}

// ─── Checks ─────────────────────────────────────────────────────────────────
html = htmlOf(join(root, 'packages/reader/dist/reader-html.ts'));
let failed = 0;
const ok = (name, pass, detail = '') => {
  if (!pass) failed++;
  console.log(`${pass ? 'ok  ' : 'FAIL'} ${name}${pass || !detail ? '' : `\n     ${detail}`}`);
};
// Pictures never hold up the text (rule 2).
for (const layout of part === 'pictures' ? ['pages', 'scroll'] : []) {
  const start = { chapter_uid: uid[2] };
  const imgs = () =>
    js(`(() => {
      const d = window.__arp.doc;
      return [...d.images].map((i) => i.naturalWidth);
    })()`);
  await openBook({ start, hold: true, settings: { layout } });
  ok(
    `${layout}: text shows before slow pictures`,
    await js('window.__lab.ready !== null && window.__lab.held.length > 0'),
  );
  ok(
    `${layout}: their places are empty`,
    JSON.stringify(await imgs()) === '[1,1]',
    JSON.stringify(await imgs()),
  );
  const place = await last('relocate');
  await js('window.__lab.arrive()');
  await until(`[...window.__arp.doc.images].every((i) => i.naturalWidth === 300)`, 5000).catch(() => {});
  ok(
    `${layout}: then the pictures appear`,
    JSON.stringify(await imgs()) === '[300,300]',
    JSON.stringify(await imgs()),
  );
  await sleep(300);
  await shot(`${layout}-0-pictures`);
  const now = await last('relocate');
  // A place is a range: the page still starts where it did, and ends sooner now that pictures take room.
  const from = (l) => l.cfi.split(',').slice(0, 2).join();
  ok(
    `${layout}: and the place stays`,
    now.para_id === place.para_id && from(now) === from(place),
    `${place.cfi} → ${now.cfi}`,
  );

  // Coming back to text below pictures that arrive late: it stays on screen.
  const below =
    sealed.manifest.chapters[2].paragraphs?.[9]?.id ??
    (await js(`window.__arp.doc.querySelectorAll('p')[8].id`));
  await openBook({ start: { ...start, para_id: below }, hold: true, settings: { layout } });
  const seen = () =>
    js(`(() => {
      const d = window.__arp.doc;
      const p = d.getElementById(${JSON.stringify(below)});
      const f = d.defaultView.frameElement.getBoundingClientRect();
      const q = [...p.getClientRects()][0];
      return { x: Math.round(q.left + f.left), y: Math.round(q.top + f.top) };
    })()`);
  const was = await seen();
  await js('window.__lab.arrive()');
  await until(`[...window.__arp.doc.images].every((i) => i.naturalWidth === 300)`, 5000);
  await sleep(300);
  const is = await seen();
  const inView = (q) => q.x >= 0 && q.x < 390 && q.y >= 0 && q.y < 844;
  ok(
    `${layout}: text below late pictures stays on screen`,
    inView(was) && inView(is),
    JSON.stringify({ below, was, is }),
  );
  await openBook({ start, settings: { layout } });
  ok(
    `${layout}: pictures on the phone are there from the start`,
    JSON.stringify(await imgs()) === '[300,300]',
    JSON.stringify(await imgs()),
  );
}

const whole = (t) => /^\S[\s\S]*\S$/.test(t);

for (const layout of ['pages', 'scroll'].filter((l) => l === part)) {
  await openBook({ settings: { layout } });
  await shot(`${layout}-1-open`);
  const start = await at();
  await draw([[120, 300]], { hold: 480 });
  let s = await last('selection');
  ok(
    `${layout}: holding selects one whole word`,
    s && !/\s/.test(s.text) && s.rects.length === 1,
    JSON.stringify(s),
  );
  await draw([[330, 600]]);
  ok(
    `${layout}: a tap elsewhere clears it and does nothing else`,
    (await count('selection.cleared')) === 1 && !(await count('tap')),
  );

  await draw(
    [
      [120, 220],
      [300, 224],
      [200, 340],
    ],
    { hold: 480 },
  );
  s = await last('selection');
  ok(
    `${layout}: drawing down takes several lines`,
    s && s.rects.length >= 4 && whole(s.text),
    JSON.stringify(s),
  );
  ok(
    `${layout}: the page stayed put`,
    JSON.stringify(await at()) === JSON.stringify(start),
    JSON.stringify(await at()),
  );
  await sleep(1200);
  ok(`${layout}: the selection stays after the finger lifts`, (await count('selection.cleared')) === 1);
  await shot(`${layout}-2-drawn`);

  // Touching a handle without moving it changes nothing.
  for (const [x, y] of [
    [s.rects[0].x, s.rects[0].y + 8],
    [s.rects.at(-1).x + s.rects.at(-1).w, s.rects.at(-1).y + s.rects.at(-1).h - 8],
  ]) {
    await draw([[x, y]]);
    const same = await last('selection');
    ok(`${layout}: touching a handle changes nothing`, same.text === s.text, same.text);
  }

  // The end handle: under the last line, at its right edge.
  const box = s.rects[s.rects.length - 1];
  const from = s.text.length;
  await draw([
    [box.x + box.w, box.y + box.h - 8],
    [300, box.y + box.h + 50],
  ]);
  const longer = await last('selection');
  ok(
    `${layout}: the end handle makes it longer`,
    longer.text.length > from && longer.text.startsWith(s.text.slice(0, 20)),
    `${from} → ${longer.text.length}`,
  );
  const top = longer.rects[0];
  await draw([
    [top.x, top.y + 6],
    [top.x + 40, top.y + 75],
  ]);
  const shorter = await last('selection');
  ok(
    `${layout}: the start handle makes it shorter`,
    shorter.text.length < longer.text.length && longer.text.endsWith(shorter.text.slice(-15)),
    `${longer.text.length} → ${shorter.text.length}`,
  );
  await draw([[330, 600]]);

  await draw(
    [
      [250, 400],
      [120, 230],
    ],
    { hold: 480 },
  );
  s = await last('selection');
  ok(`${layout}: drawing up works too`, s.rects.length >= 5 && whole(s.text), JSON.stringify(s.rects.length));
  await js(`window.__lab.send({ type: 'selection.clear' })`);
  await sleep(100);

  const drags = await count('selection');
  if (layout === 'pages') {
    await draw(
      [
        [300, 300],
        [60, 305],
      ],
      { gap: 6 },
    );
    await sleep(400);
    ok(
      'pages: a quick swipe still turns the page',
      (await at()).page === start.page + 1 && (await count('selection')) === drags,
    );
    await draw([[190, 300]]);
    ok('pages: a tap in the middle still opens the controls', (await last('tap'))?.zone === 'center');
    // Down to the bottom edge and held there: the drawing goes on over the page.
    const p = (await at()).page;
    await draw(
      [
        [120, 500],
        [200, 630],
      ],
      { hold: 480, rest: 1500 },
    );
    s = await last('selection');
    ok(
      'pages: holding at the bottom edge goes on to the next page',
      (await at()).page > p && whole(s.text),
      JSON.stringify([p, await at()]),
    );
    await js(`window.__lab.send({ type: 'selection.clear' })`);
  } else {
    await draw(
      [
        [200, 500],
        [200, 200],
      ],
      { gap: 8 },
    );
    await sleep(500);
    ok(
      'scroll: a drag still scrolls',
      (await last('relocate')).percent > 0 && (await count('selection')) === drags,
    );
  }
}

// ─── The 1,000-character limit ──────────────────────────────────────────────
if (part === 'pages') {
  await openBook({
    settings: { layout: 'pages', font_size: 14, line_spacing: 1.35 },
    start: { chapter_uid: uid[1] },
  });
  await draw(
    [
      [40, 90],
      [330, 620],
    ],
    { hold: 480 },
  );
  const long = await js(
    `(() => { const p = window.__lab.last('selection').payload; return { clipped: p.clipped, rects: p.rects.length, last: p.rects.at(-1).y }; })()`,
  );
  ok(
    'a passage stops at 1,000 characters and says so',
    long.clipped === true && long.rects > 8,
    JSON.stringify(long),
  );
}

// ─── Scrolling from chapter to chapter ──────────────────────────────────────
/** Drags to the end of the chapter, never far enough past it to pull the next one in. */
const toEnd = async () => {
  for (let i = 0; i < 40; i++) {
    const left = await js(
      `(() => { const r = document.querySelector('foliate-view').renderer; return r.viewSize - r.end; })()`,
    );
    if (left <= 2) return true;
    await draw(
      [
        [200, 560],
        [200, 560 - Math.min(470, left + 50)],
      ],
      { step: 40, gap: 8 },
    );
  }
  return false;
};
/** Finger down and along, without lifting. */
async function press(points, { step = 12, gap = 12 } = {}) {
  let [x, y] = points[0];
  await idle();
  await touch('touchStart', x, y);
  await along([x, y], points.slice(1), { step, gap });
}
async function along([x, y], points, { step = 12, gap = 12 } = {}) {
  for (const [tx, ty] of points) {
    const n = Math.max(1, Math.ceil(Math.hypot(tx - x, ty - y) / step));
    for (let i = 1; i <= n; i++) {
      await touch('touchMove', x + ((tx - x) * i) / n, y + ((ty - y) * i) / n);
      await sleep(gap);
    }
    [x, y] = [tx, ty];
  }
}
/** Finger up, and the page comes to rest. */
const lift = async () => {
  await touch('touchEnd');
  await sleep(60);
  await until('!window.__arp.crossing', 4000);
  await sleep(100);
};
/** The page, and the neighbour showing beside it: where they stand and what they hold. */
const pulled = () =>
  js(`(() => {
    const page = document.querySelector('foliate-view');
    const box = [...document.body.children].find((e) => e.querySelector?.('iframe') && getComputedStyle(e).visibility === 'visible' && e.id !== 'book');
    const f = box?.querySelector('iframe');
    const d = f?.contentDocument;
    return {
      page: Math.round(page.getBoundingClientRect().top),
      box: box ? Math.round(box.getBoundingClientRect().top) : null,
      in: d ? { title: d.querySelector('h1')?.textContent, h1: Math.round(d.querySelector('h1').getBoundingClientRect().top + f.offsetTop), height: Math.round(d.documentElement.getBoundingClientRect().height) } : null,
    };
  })()`);
const landed = () =>
  js(`(() => {
    const d = window.__arp.doc, f = d.defaultView.frameElement.getBoundingClientRect();
    return { title: d.querySelector('h1')?.textContent, h1: Math.round(d.querySelector('h1').getBoundingClientRect().top + f.top), height: Math.round(d.documentElement.getBoundingClientRect().height), frames: document.querySelectorAll('body > div iframe').length };
  })()`);
const nearEnd = async (px) => {
  await js(
    `(() => { const r = document.querySelector('foliate-view').renderer; r.containerPosition = r.viewSize - r.size - ${px}; })()`,
  );
  await sleep(500);
};

if (part === 'chapters') {
  await openBook({ settings: { layout: 'scroll' } });
  ok('scroll: reaches the end of a chapter', await toEnd());
  const first = await at();
  ok('scroll: arriving at the end does not jump on by itself', first.index === 0, JSON.stringify(first));
  await shot('scroll-3-divider');
  await draw([
    [200, 400],
    [200, 370],
  ]);
  ok('scroll: a small pull stays', (await at()).index === 0);
  await draw([
    [200, 500],
    [200, 380],
  ]);
  await sleep(500);
  ok('scroll: pulling on opens the next chapter', (await at()).index === 1, JSON.stringify(await at()));
  await shot('scroll-4-next');
  await draw([
    [200, 200],
    [200, 330],
  ]);
  await sleep(500);
  const backAt = await js(
    `(() => { const r = document.querySelector('foliate-view').renderer; return [window.__arp.page.index, r.viewSize - r.end]; })()`,
  );
  ok(
    'scroll: pulling down at the top goes back to the end of the chapter before',
    backAt[0] === 0 && backAt[1] <= 60,
    JSON.stringify(backAt),
  );

  // ─── One movement across, and the picture under the finger ──────────────────
  await openBook({ settings: { layout: 'scroll' } });
  await nearEnd(120);
  await press([
    [200, 560],
    [200, 300],
  ]);
  const mid = await pulled();
  await shot('scroll-6-pulling');
  ok(
    'scroll: the next chapter rises under one long drag, slower than the finger',
    mid.page < -30 && mid.page > -70 && mid.box === mid.page + H && mid.in?.title === 'Market day',
    JSON.stringify(mid),
  );
  await lift();
  let now = await landed();
  ok(
    'scroll: the same drag opens it, with every line where it was drawn',
    now.title === 'Market day' && now.h1 === mid.in.h1 && now.height === mid.in.height,
    JSON.stringify({ mid: mid.in, now }),
  );
  await shot('scroll-7-landed');
  await press([
    [200, 200],
    [200, 330],
  ]);
  const up = await pulled();
  await shot('scroll-8-pulling-back');
  ok(
    'scroll: pulling down draws in the end of the chapter before',
    up.page > 25 && up.box === up.page - H && up.in?.title === 'The river',
    JSON.stringify(up),
  );
  await along([200, 330], [[200, 215]]);
  await lift();
  now = await landed();
  ok(
    'scroll: turning back before letting go changes nothing',
    now.title === 'Market day' && (await pulled()).page === 0 && (await pulled()).box === null,
    JSON.stringify({ now, after: await pulled() }),
  );
  await nearEnd(0);
  await draw(
    [
      [200, 500],
      [200, 420],
    ],
    { gap: 8 },
  );
  ok(
    'scroll: letting go early settles back',
    (await at()).index === 1 && (await pulled()).page === 0,
    JSON.stringify(await pulled()),
  );
  // The next chapter can't be read: asked for once, not on every move, and again with a new finger.
  await openBook({ settings: { layout: 'scroll' }, lost: 'c1.' });
  const asked = () => js("window.__lab.asked.filter((p) => p.startsWith('c1.')).length");
  for (const px of [160, 140, 120, 100, 80, 60]) await nearEnd(px);
  const once = await asked();
  await touch('touchStart', 200, 300);
  await touch('touchEnd');
  await nearEnd(50);
  ok(
    'scroll: a next chapter that fails to load is not asked for over and over',
    once === 1 && (await asked()) === 2,
    JSON.stringify([once, await asked()]),
  );
  // Pictures that come after a waiting chapter was drawn: it grows with them.
  await openBook({ settings: { layout: 'scroll' }, start: { chapter_uid: uid[1] }, hold: true });
  await nearEnd(60);
  const waiting2 = () =>
    js(
      `(() => { const f = [...document.querySelectorAll('body > div iframe')].find((x) => x.contentDocument?.images.length); return f ? [f.getBoundingClientRect().height, f.contentDocument.documentElement.getBoundingClientRect().height].map(Math.round) : null; })()`,
    );
  const small = await waiting2();
  await js('window.__lab.arrive()');
  await sleep(400);
  const grown = await waiting2();
  ok(
    'scroll: a waiting chapter grows with its late pictures',
    !!small && !!grown && grown[0] > small[0] && grown[0] === grown[1],
    JSON.stringify({ small, grown }),
  );
  await openBook({ settings: { layout: 'scroll' }, start: { chapter_uid: uid[1] } });
  // A quick flick a little above the end runs to it and rests.
  await nearEnd(300);
  await draw(
    [
      [200, 560],
      [200, 330],
    ],
    { step: 60, gap: 8 },
  );
  await sleep(900);
  ok('scroll: a flick rests at the end', (await at()).index === 1, JSON.stringify(await at()));
}

if (part === 'paid') {
  // The end of a preview, with Pay as you read on: only a pull that starts there may ask.
  await openBook({
    settings: { layout: 'scroll' },
    access: Object.fromEntries(uid.map((u, i) => [u, i === 0 ? 'partial' : 'locked'])),
  });
  await nearEnd(120);
  await draw(
    [
      [200, 600],
      [200, 60],
    ],
    { step: 20 },
  );
  ok(
    'scroll: a drag that ran into the price asks for nothing',
    (await js('window.__lab.charge')) === 0,
    String(await js('window.__lab.charge')),
  );
  await draw([
    [200, 560],
    [200, 400],
  ]);
  ok(
    'scroll: a new pull there asks once',
    (await js('window.__lab.charge')) === 1,
    String(await js('window.__lab.charge')),
  );

  // Swipe layout: no neighbour is ever loaded.
  await openBook({ settings: { layout: 'pages' } });
  ok('pages: nothing waits beside the page', (await landed()).frames === 0);

  // ─── A paid chapter ─────────────────────────────────────────────────────────
  await openBook({ settings: { layout: 'scroll' }, start: { chapter_uid: uid[2] } });
  await toEnd();
  await draw([
    [200, 500],
    [200, 380],
  ]);
  await sleep(600);
  ok('scroll: the paid chapter shows its gate', (await at()).index === 3, JSON.stringify(await at()));
  await shot('scroll-5-paid');
  for (const d of [20, 60, 100])
    await draw([
      [200, 500],
      [200, 500 - d],
    ]);
  ok('scroll: small pulls at the gate ask for nothing', (await js('window.__lab.charge')) === 0);
  await press([
    [200, 560],
    [200, 425],
  ]);
  await shot('scroll-9-price');
  await touch('touchCancel');
  await sleep(500);
  ok(
    'scroll: a pull that is interrupted asks for nothing',
    (await js('window.__lab.charge')) === 0 && (await pulled()).page === 0,
  );
  await draw([
    [200, 560],
    [200, 400],
  ]);
  ok(
    'scroll: a long pull at the gate asks once',
    (await js('window.__lab.charge')) === 1,
    String(await js('window.__lab.charge')),
  );
}

ok('no errors on the page', thrown.length === 0 && (await count('error')) === 0, thrown.join('\n'));
console.log(failed ? `${failed} failed` : 'all passed');
await close(failed ? 1 : 0);
