// Website app screens: prototype screens at 375x780 @2x with the made-up books swapped for the public domain
// classics in apps/web/public/covers. Usage: node tools/web-screens.mjs . apps/web/public/screens home book unlock library community room explore
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
const [root, out, ...ids] = process.argv.slice(2);
const chrome = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const page = readFileSync(join(root, 'prototype/index.html'), 'utf8');
mkdirSync(out, { recursive: true });
const cov = (s) => pathToFileURL(join(root, 'apps/web/public/covers', s + '.jpg')).href;
const covers = {
  c1: 'pride-and-prejudice',
  c2: 'little-women',
  c3: 'jane-eyre',
  c4: 'pilgrims-progress',
  c5: 'anne-of-green-gables',
  c6: 'secret-garden',
  c7: 'iola-leroy',
  c8: 'pollyanna',
};
const coverCss = Object.entries(covers)
  .map(([c, s]) => `.cv.${c}{background:#222 url("${cov(s)}") center/cover no-repeat!important}`)
  .join('');
const css = `body{margin:0;background:#fff}.stagebar,.nav,.notes,.menu-btn{display:none!important}
.device{position:fixed!important;left:0!important;top:0!important;width:375px!important;height:780px!important;border-radius:0!important;box-shadow:none!important;flex:none!important}
${coverCss}.cv::before,.cv::after{display:none!important}.cv>b,.cv>small{visibility:hidden!important}.cv{box-shadow:0 8px 16px -8px rgba(0,0,0,.45)!important}`;
const titles = [
  ['Harmattan Letters', 'Pride and Prejudice'],
  ['The Alignment', 'Jane Eyre'],
  ['Still Waters, Lagos', 'Little Women'],
  ['Seven Bridges to Jos', 'The Pilgrim’s Progress'],
  ['Ruth of Ibadan', 'Anne of Green Gables'],
  ['A House Called Grace', 'The Secret Garden'],
  ['Psalms for the Danfo', 'Iola Leroy'],
  ['Bread on Water', 'Pollyanna'],
];
const authors = [
  ['Ifeoma Nwachukwu', 'Jane Austen'],
  ['I. Nwachukwu', 'J. Austen'],
  ['Adaeze Rosemary Possible', 'Charlotte Brontë'],
  ['Adaeze R. Possible', 'Charlotte Brontë'],
  ['Adaeze Rosemary', 'Charlotte Brontë'],
  ['A. R. Possible', 'C. Brontë'],
  ['Chioma Okafor', 'Louisa May Alcott'],
  ['C. Okafor', 'L. M. Alcott'],
  ['Musa Danladi', 'John Bunyan'],
  ['Tolu Adebayo', 'L. M. Montgomery'],
  ['Kemi Ogunleye', 'F. H. Burnett'],
  ['Emeka Obi', 'Frances Harper'],
  ['Halima Bello', 'Eleanor H. Porter'],
];
for (const raw of ids) {
  const id = raw.replace(/^s-/, '');
  const pairs = id === 'community' ? titles : [...titles, ...authors];
  const js = `(()=>{const P=${JSON.stringify(pairs)};const w=document.createTreeWalker(document.body,NodeFilter.SHOW_TEXT);let n;while((n=w.nextNode())){let t=n.nodeValue;for(const [a,b] of P)t=t.split(a).join(b);if(t!==n.nodeValue)n.nodeValue=t}
document.querySelectorAll('.pay-perks li').forEach(li=>{if(/paid in full/.test(li.textContent))li.remove()});
document.querySelectorAll('.bk-follow').forEach(b=>b.remove());
document.querySelectorAll('.bk-meta').forEach(m=>m.textContent=m.textContent.replace('Christian & Faith','Classic romance'));{const w2=document.createTreeWalker(document.body,NodeFilter.SHOW_TEXT);let m;while((m=w2.nextNode())){if(m.nodeValue.includes('Christian & Faith ·'))m.nodeValue=m.nodeValue.split('Christian & Faith ·').join('Classics ·')}}})()`;
  const tmp = join(out, `_${id}.html`);
  writeFileSync(
    tmp,
    `<!doctype html><meta charset=utf8><style>[hidden]{display:none!important}${css}</style>${page}
<script>setTimeout(()=>{location.hash='${id}';setTimeout(()=>{${js};document.getAnimations().forEach(a=>{try{a.finish()}catch(e){}})},400)},200)</script>`,
  );
  execFileSync(
    chrome,
    [
      '--headless=new',
      '--disable-gpu',
      '--hide-scrollbars',
      '--allow-file-access-from-files',
      '--window-size=375,780',
      '--force-device-scale-factor=2',
      '--virtual-time-budget=4000',
      `--screenshot=${join(out, id + '.png')}`,
      pathToFileURL(tmp).href,
    ],
    { stdio: 'ignore' },
  );
  console.log(id);
}
