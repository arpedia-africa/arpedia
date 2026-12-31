// Book page styles inside foliate's section iframes (prototype .page, .chap-h, flow 04 rule 63).
// Paragraph ids and element order never change: only attributes and these styles do, so CFIs hold.
import { READER_THEMES, type ReaderSettings } from '../protocol';

const FAMILIES: Record<ReaderSettings['font'], string> = {
  literata: "'Literata', Georgia, serif",
  /** The stored name from when this choice was Inter. */
  inter: "'Google Sans Flex', system-ui, sans-serif",
  serif: "'Gelasio', 'Literata', Georgia, serif",
  atkinson: "'Atkinson Hyperlegible', 'Google Sans Flex', sans-serif",
};

export const UI_FONT = "'Google Sans Flex', system-ui, sans-serif";
export const DISPLAY_FONT = UI_FONT;

/** Orange label colours: --org-ink on light pages, the prototype's #F5B36A on dark. */
export const labelInk = (s: ReaderSettings) => (s.theme === 'dark' ? '#F5B36A' : '#9A4F00');

const line = (s: ReaderSettings) => (s.theme === 'dark' ? 'rgba(232,224,212,.16)' : 'rgba(29,26,22,.12)');
const soft = (s: ReaderSettings) => (s.theme === 'dark' ? 'rgba(232,224,212,.72)' : 'rgba(29,26,22,.68)');

/** `height`: the page's own, so a short chapter still takes touches all the way down when scrolling. */
export function bookCss(s: ReaderSettings, height: number): string {
  const t = READER_THEMES[s.theme];
  // The prototype draws 17 px with line-height 1.72 at "Normal"; scale its spacing with the setting.
  const lh = (s.line_spacing / 1.6) * 1.72;
  return `
html{color-scheme:${s.theme === 'dark' ? 'dark' : 'light'};-webkit-text-size-adjust:none}
${s.layout === 'scroll' ? `html{min-height:${Math.max(0, height - 40)}px}` : ''}
html,body{background:${t.page}!important;color:${t.text}!important}
body{font-family:${FAMILIES[s.font]};font-size:${s.font_size}px;line-height:${lh.toFixed(3)};
  -webkit-touch-callout:none;-webkit-user-select:none;user-select:none;-webkit-user-drag:none;overflow-wrap:break-word;hyphens:auto}
p{margin:0 0 ${Math.round((12 / 17) * s.font_size)}px;text-indent:1.4em;text-wrap:pretty;orphans:2;widows:2}
h1+p,h2+p,h3+p,.scene-break+p,figure+p{text-indent:0}
h1{font-family:${DISPLAY_FONT};font-weight:800;font-size:${Math.round((26 / 17) * s.font_size)}px;letter-spacing:-0.02em;
  line-height:1.05;margin:0 0 16px;text-indent:0;color:inherit}
h1[data-arp-label]::before{content:attr(data-arp-label);display:block;font-family:${UI_FONT};font-size:11px;font-weight:700;
  color:${labelInk(s)};letter-spacing:.08em;text-transform:uppercase;margin-bottom:6px;line-height:1.4}
a{color:inherit}
[data-arp-gate]{display:block;break-inside:avoid}
[data-arp-next]{display:block;margin:22px 0 0;padding:26px 0 30px;border-top:1px solid ${line(s)};text-align:center;
  font-family:${UI_FONT};font-size:13px;font-weight:600;line-height:1.35;color:${labelInk(s)};text-indent:0}
[data-arp-next]::before{content:attr(data-arp-next);display:block;font-weight:400;color:${soft(s)}}
[data-arp-next] i{display:block;margin:3px 0 8px}
[data-arp-next] i::before{content:attr(data-title);font-style:normal;font-weight:700;font-size:17px;color:${t.text}}
[data-arp-next] u{text-decoration:none}
[data-arp-next] u::before{content:attr(data-note)}
[data-arp-next]::after{content:"";display:block;width:120px;height:3px;border-radius:3px;margin:8px auto 0;
  background:linear-gradient(#F5931F,#F5931F) 0 0/var(--pulled,0%) 100% no-repeat ${line(s)}}
`;
}
