'use client';

import { useEffect, useImperativeHandle, useLayoutEffect, useRef, useState, type Ref } from 'react';
import { SCENE_BREAK, wordsIn, type Block, type Chapter } from './edit';

export interface EditorHandle {
  /** The paragraph the cursor is in, counted from 0; -1 when it isn't in the text. */
  cursor: () => number;
}

const TOOLS = [
  ['bold', 'Bold'],
  ['italic', 'Italic'],
  null,
  ['quote', 'Quote'],
  ['h3', 'Subheading'],
  ['scene', 'Scene break'],
  null,
  ['undo', 'Undo typing'],
  ['redo', 'Redo typing'],
  ['clear', 'Clear style'],
] as const;
const FACE: Record<string, React.ReactNode> = {
  bold: <b>B</b>,
  italic: <i style={{ fontFamily: 'var(--f-r)' }}>I</i>,
  undo: 'Undo',
  redo: 'Redo',
};

/** The text's paragraphs as elements; the browser sometimes leaves loose text between them. */
const tops = (ed: HTMLElement) =>
  [...ed.childNodes].filter(n => n instanceof HTMLElement || !!n.textContent?.trim()) as (HTMLElement | Text)[];

/**
 * The whole chapter as text staff can type in (flow 12 rule 35a). The browser owns the text while it is
 * open: it is drawn once, and typing only reads it back, so the cursor never jumps. Mount it again
 * (`key`) to show other text. Paragraphs carry their ids, so readers' places and highlights survive.
 */
export function ChapterEditor({
  chapter,
  locked,
  onChange,
  ref,
  children,
}: {
  chapter: Chapter;
  locked: boolean;
  onChange: (blocks: Block[]) => void;
  ref: Ref<EditorHandle>;
  /** Links beside the word count. */
  children?: React.ReactNode;
}) {
  const box = useRef<HTMLDivElement>(null);
  /** Each element's text when it was drawn, to tell what has been typed in since. */
  const drawn = useRef(new WeakMap<Node, { outer: string; block: Block }>());
  const drawnById = useRef(new Map<string, { outer: string; block: Block }>());
  const caret = useRef<Node | null>(null);
  const [on, setOn] = useState<Record<string, boolean>>({});

  const draw = (b: Block) => {
    const t = document.createElement('template');
    t.innerHTML = b.html;
    let el = t.content.firstElementChild as HTMLElement | null;
    if (!el || t.content.childNodes.length > 1) {
      el = document.createElement('div');
      el.append(t.content);
    }
    if (b.id) el.dataset.p = b.id;
    if (b.locked) el.contentEditable = 'false';
    drawn.current.set(el, { outer: el.outerHTML, block: b });
    if (b.id) drawnById.current.set(b.id, drawn.current.get(el)!);
    return el;
  };
  const first = useRef(chapter.blocks);
  useLayoutEffect(() => {
    box.current!.replaceChildren(...first.current.map(draw));
    document.execCommand('defaultParagraphSeparator', false, 'p');
  }, []);

  const read = (): Block[] => {
    const list = tops(box.current!);
    // Pressing Enter copies a paragraph's id. The first one with words in it keeps the id: at the very
    // start of a paragraph that is the second, because the new empty line comes before it.
    const owner = new Map<string, Node>();
    for (const el of list) {
      const id = el instanceof HTMLElement ? el.dataset.p : undefined;
      const held = id ? owner.get(id) : undefined;
      if (id && (!held || (!held.textContent?.trim() && !!el.textContent?.trim()))) owner.set(id, el);
    }
    return list.map(el => {
      if (!(el instanceof HTMLElement)) return { html: `<p>${el.textContent!.replace(/&/g, '&amp;').replace(/</g, '&lt;')}</p>`, edited: true, locked: false };
      const id = el.dataset.p && owner.get(el.dataset.p) === el ? el.dataset.p : undefined;
      const was = (id && drawnById.current.get(id)) || drawn.current.get(el);
      const outer = el.outerHTML;
      if (was?.outer === outer && was.block.id === id) return was.block;
      const copy = el.cloneNode(true) as HTMLElement;
      for (const n of [copy, ...copy.querySelectorAll<HTMLElement>('[data-p],[style],[contenteditable]')])
        for (const a of ['data-p', 'style', 'contenteditable']) n.removeAttribute(a);
      // Browsers type a hard space at the end of a run of text; it would stop the line from wrapping.
      const hard = was?.block.html.includes('\u00a0') || was?.block.html.includes('&nbsp;');
      const html = hard ? copy.outerHTML : copy.outerHTML.replace(/ ?&nbsp; ?/g, ' ');
      return { ...(id ? { id } : {}), html, edited: true, locked: false };
    });
  };
  const changed = () => onChange(read());

  /** The paragraphs the selection touches. */
  const selected = (): HTMLElement[] => {
    const s = getSelection();
    if (!s?.rangeCount || !box.current?.contains(s.anchorNode)) return [];
    const r = s.getRangeAt(0);
    return tops(box.current).filter((n): n is HTMLElement => n instanceof HTMLElement && r.intersectsNode(n));
  };

  useEffect(() => {
    const moved = () => {
      const [el] = selected();
      if (!el) return;
      caret.current = el;
      setOn({
        bold: document.queryCommandState('bold'),
        italic: document.queryCommandState('italic'),
        quote: el.nodeName === 'BLOCKQUOTE',
        h3: el.nodeName === 'H3',
      });
    };
    document.addEventListener('selectionchange', moved);
    return () => document.removeEventListener('selectionchange', moved);
  }, []);

  useImperativeHandle(ref, () => ({
    cursor: () => (caret.current ? tops(box.current!).indexOf(caret.current as HTMLElement) : -1),
  }));

  const run = (cmd: string, value?: string) => document.execCommand(cmd, false, value);
  /** Turning a paragraph into a quote or subheading makes a new element: give it its id back. */
  const format = (tag: string) => {
    const before = selected().map(e => e.dataset.p);
    run('formatBlock', tag);
    const taken = new Set([...box.current!.querySelectorAll<HTMLElement>('[data-p]')].map(e => e.dataset.p));
    const bare = selected().filter(e => !e.dataset.p);
    const lost = before.filter(id => id && !taken.has(id));
    bare.forEach((e, i) => lost[i] && (e.dataset.p = lost[i]));
  };
  const press = (tool: string) => {
    const ed = box.current!;
    if (!selected().length) ed.focus();
    const at = selected()[0];
    if (tool === 'bold' || tool === 'italic' || tool === 'undo' || tool === 'redo') run(tool);
    else if (at?.contentEditable === 'false' && tool !== 'scene') return;
    else if (tool === 'h3') format(at?.nodeName === 'H3' ? 'p' : 'h3');
    else if (tool === 'quote') {
      const inner = at?.nodeName === 'BLOCKQUOTE' ? [...at.children].filter(c => c.nodeName === 'P') : [];
      if (inner.length) {
        // A quote that came with paragraphs inside: they step out of it.
        if (at!.dataset.p) (inner[0] as HTMLElement).dataset.p = at!.dataset.p;
        at!.replaceWith(...at!.childNodes);
      } else format(at?.nodeName === 'BLOCKQUOTE' ? 'p' : 'blockquote');
    } else if (tool === 'scene') {
      const el = draw({ html: SCENE_BREAK, edited: true, locked: true });
      const after = at ?? ed.lastElementChild;
      if (after) after.after(el);
      else ed.append(el);
    } else {
      run('removeFormat');
      format('p');
    }
    changed();
  };

  return (
    <div className="ct-edbox">
      <div className="ct-tools" role="toolbar" aria-label="Text formatting">
        {TOOLS.map((t, i) =>
          t ? (
            <button
              key={t[0]}
              type="button"
              title={t[1]}
              aria-label={t[1]}
              aria-pressed={t[0] in on ? on[t[0]] : undefined}
              disabled={locked}
              // Keeps the cursor and selection in the text.
              onMouseDown={e => e.preventDefault()}
              onClick={() => press(t[0])}
            >
              {FACE[t[0]] ?? t[1]}
            </button>
          ) : (
            <i className="sp" key={i}></i>
          ),
        )}
      </div>
      <div
        ref={box}
        className="ct-ed"
        contentEditable={!locked}
        suppressContentEditableWarning
        role="textbox"
        aria-multiline="true"
        aria-label={`Text of ${chapter.title}`}
        spellCheck
        onInput={changed}
        onPaste={e => {
          e.preventDefault();
          run('insertText', e.clipboardData.getData('text/plain'));
        }}
        onDrop={e => e.preventDefault()}
      ></div>
      <div className="ct-edfoot">
        <span>{`${wordsIn(chapter.blocks).toLocaleString('en-NG')} words`}</span>
        {children}
      </div>
    </div>
  );
}
