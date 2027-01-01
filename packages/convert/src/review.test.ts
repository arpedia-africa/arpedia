import { strToU8, zipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import { fileDetails, namesSomeoneElse } from './file-details';
import { applyReview, editedBlock, reviewChanges, type ReviewChapter } from './review';
import type { WorkChapter } from './verify';
import type { WorkCopy } from './work';

const pic = { path: 'img/1.jpg', width: 800, height: 900, bytes: 1000, alone: true };
const chapter = (title: string, n: number, extra: Partial<WorkChapter> = {}): WorkChapter => ({
  title,
  titled: true,
  kind: 'chapter',
  parentOrd: null,
  front: null,
  blocks: Array.from({ length: n }, (_, i) => ({
    html: `<p>${title} ${i}</p>`,
    text: `${title} ${i}`,
    words: 2,
  })),
  words: n * 2,
  wordsBefore: 0,
  imagePages: 0,
  pages: 0,
  priceCredits: 0,
  ...extra,
});
const uid = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;
const work: WorkCopy = {
  v: 1,
  chapters: [
    chapter('One', 3),
    chapter('Two', 2, {
      blocks: [
        { html: '<p>Two 0</p>', text: 'Two 0', words: 2 },
        { html: '<p><img src="img/1.jpg" alt=""/></p>', text: '', words: 0, images: [pic] },
      ],
    }),
    chapter('Three', 2),
  ],
  anchors: {
    uids: [uid(1), uid(2), uid(3)],
    ids: [
      ['a0', 'a1', 'a2'],
      ['b0', 'b1'],
      ['c0', 'c1'],
    ],
    fps: [
      ['fa0', 'fa1', 'fa2'],
      ['fb0', 'fb1'],
      ['fc0', 'fc1'],
    ],
    migrations: [],
  },
  preview: { chapter: 0, paragraph: 0, percent: 10, freeThrough: -1 } as WorkCopy['preview'],
  words: 12,
  pages: 1,
  price: 1,
  tocChapters: [3],
};
/** The book as the console would send it with nothing touched. */
const same = (): ReviewChapter[] =>
  work.chapters.map((c, i) => ({
    uid: work.anchors.uids[i]!,
    title: c.title,
    blocks: work.anchors.ids[i]!.map((id) => ({ id })),
  }));

describe('editedBlock', () => {
  const known = new Map([[pic.path, pic]]);
  it('keeps the formatting staff can use', () => {
    expect(editedBlock('<p>Some <b>bold</b> and <i>slanted</i></p>', known)).toEqual({
      html: '<p>Some <b>bold</b> and <i>slanted</i></p>',
      text: 'Some bold and slanted',
      words: 4,
    });
    expect(editedBlock('<blockquote>Eleven</blockquote>', known)!.html).toBe(
      '<blockquote>Eleven</blockquote>',
    );
    expect(editedBlock('<h1>The rain</h1>', known)!.html).toBe('<h3>The rain</h3>');
    expect(editedBlock('<p>* * *</p>', known)).toMatchObject({ sceneBreak: true, text: '', words: 0 });
    expect(editedBlock('loose <b>text</b>', known)!.html).toBe('<p>loose <b>text</b></p>');
  });
  it('drops anything unsafe, unknown pictures and empty paragraphs', () => {
    const b = editedBlock(
      '<p onclick="x()">Hi<script>alert(1)</script><img src="https://e.vil/x.png"></p>',
      known,
    )!;
    expect(b.html).toBe('<p>Hi</p>');
    expect(b.images).toBeUndefined();
    expect(editedBlock('<p><br></p>', known)).toBeNull();
    expect(editedBlock('<p><img src="img/9.jpg"></p>', known)).toBeNull();
    expect(editedBlock('<p><img src="img/1.jpg"></p>', known)!.images).toEqual([pic]);
  });
});

describe('applyReview', () => {
  it('changes nothing when nothing changed', async () => {
    const out = await applyReview(work, same());
    expect(out.anchors).toEqual(work.anchors);
    expect(out.chapters.map((c) => c.blocks)).toEqual(work.chapters.map((c) => c.blocks));
    expect(out.tocChapters).toEqual([3]);
    expect(reviewChanges(work, out)).toEqual([]);
  });

  it('rewrites a paragraph in place and says so', async () => {
    const next = same();
    next[0]!.blocks[1] = { id: 'a1', html: '<p>New <b>words</b> here</p>' };
    next[0]!.blocks.push({ html: '<p>Added</p>' });
    const out = await applyReview(work, next);
    expect(out.anchors.ids[0]!.slice(0, 3)).toEqual(['a0', 'a1', 'a2']);
    expect(out.anchors.ids[0]![3]).toMatch(/^p_/);
    expect(out.anchors.fps[0]![0]).toBe('fa0');
    expect(out.anchors.fps[0]![1]).not.toBe('fa1');
    expect(out.words).toBe(
      work.chapters.reduce((n, c) => n + c.blocks.reduce((m, b) => m + b.words, 0), 0) + 2,
    );
    expect(reviewChanges(work, out)).toEqual(['Edited the text of “One”']);
  });

  it('gives the second half of a paragraph split with Enter its own id', async () => {
    const next = same();
    next[2]!.blocks = [{ id: 'c0', html: '<p>Three</p>' }, { id: 'c0', html: '<p>0</p>' }, { id: 'c1' }];
    const out = await applyReview(work, next);
    expect(new Set(out.anchors.ids[2]).size).toBe(3);
    expect(out.anchors.ids[2]![0]).toBe('c0');
  });

  it('moves, renames, joins, splits and removes, and names each change', async () => {
    const s = same();
    const joined = await applyReview(work, [{ ...s[0]!, blocks: [...s[0]!.blocks, ...s[1]!.blocks] }, s[2]!]);
    expect(reviewChanges(work, joined)).toEqual(['Joined “Two” to “One”']);
    expect(joined.tocChapters).toBeNull();

    const split = await applyReview(work, [
      { ...s[0]!, blocks: s[0]!.blocks.slice(0, 1) },
      { title: 'One and a half', blocks: s[0]!.blocks.slice(1) },
      s[1]!,
      s[2]!,
    ]);
    expect(reviewChanges(work, split)).toEqual(['Split “One” to make “One and a half”']);

    const moved = await applyReview(work, [s[2]!, s[0]!, { ...s[1]!, title: 'Second' }]);
    expect(reviewChanges(work, moved)).toEqual(['Renamed “Two” to “Second”', 'Moved “Three”']);

    const removed = await applyReview(work, [s[0]!, s[2]!]);
    expect(reviewChanges(work, removed)).toEqual(['Removed “Two”']);
  });

  it('notices a paragraph taken out', async () => {
    const next = same();
    next[0]!.blocks.pop();
    expect(reviewChanges(work, await applyReview(work, next))).toEqual(['Edited the text of “One”']);
  });

  it('refuses a list that makes no book', async () => {
    const s = same();
    await expect(applyReview(work, [])).rejects.toThrow(/at least one chapter/);
    await expect(applyReview(work, [{ ...s[0]!, title: ' ' }])).rejects.toThrow(/needs a title/);
    await expect(applyReview(work, [{ ...s[0]!, blocks: [{ id: 'a0', html: '<p></p>' }] }])).rejects.toThrow(
      /no text left/,
    );
    await expect(applyReview(work, [s[0]!, s[0]!])).rejects.toThrow(/changed meanwhile/);
    await expect(applyReview(work, [{ ...s[0]!, blocks: [{ id: 'zz' }] }])).rejects.toThrow(
      /changed meanwhile/,
    );
    await expect(applyReview(work, [{ ...s[0]!, blocks: [{ id: 'a0' }, { id: 'a0' }] }])).rejects.toThrow(
      /changed meanwhile/,
    );
    // Opening pages are free: story text moved there would stop counting.
    const front = {
      ...work,
      chapters: work.chapters.map((c, i) => (i ? c : { ...c, front: 'copyright' as const })),
    };
    const other = work.anchors.ids[1]!.map((id) => ({ id }));
    await expect(
      applyReview(front, [{ ...s[0]!, blocks: [...s[0]!.blocks, ...other] }, ...s.slice(2)]),
    ).rejects.toThrow(/opening page/);
  });
});

describe('fileDetails', () => {
  it('reads what Word and EPUB editors save', () => {
    const docx = zipSync({
      'docProps/core.xml': strToU8(
        '<cp:coreProperties xmlns:cp="c" xmlns:dc="d" xmlns:dcterms="t"><dc:title>The Garden</dc:title><dc:creator>Folasade Bright</dc:creator><cp:lastModifiedBy>F Bright</cp:lastModifiedBy><dcterms:modified>2024-03-11T09:00:00Z</dcterms:modified></cp:coreProperties>',
      ),
      'word/document.xml': strToU8('<w/>'),
    });
    expect(fileDetails(docx, 'docx')).toEqual({
      author: 'Folasade Bright',
      title: 'The Garden',
      saved_by: 'F Bright',
      saved_at: '2024-03-11T09:00:00.000Z',
    });
    const epub = zipSync({
      'META-INF/container.xml': strToU8(
        '<container><rootfiles><rootfile full-path="OEBPS/b.opf"/></rootfiles></container>',
      ),
      'OEBPS/b.opf': strToU8(
        '<package><metadata><dc:title>G</dc:title><dc:creator>Esther Akande</dc:creator><dc:publisher>Kachifo</dc:publisher><meta property="dcterms:modified">nonsense</meta></metadata></package>',
      ),
    });
    expect(fileDetails(epub, 'epub')).toEqual({ author: 'Esther Akande', title: 'G', publisher: 'Kachifo' });
    expect(fileDetails(new Uint8Array([1, 2, 3]), 'docx')).toBeNull();
    expect(fileDetails(docx, 'pdf')).toBeNull();
  });
  it('spots a different person, not a program or a shorter form of the name', () => {
    const ours = ['Esther Akande', 'E. A. Morayo'];
    expect(namesSomeoneElse('Folasade Bright', ours)).toBe(true);
    expect(namesSomeoneElse('AKANDE Esther O.', ours)).toBe(false);
    expect(namesSomeoneElse('Morayo', ours)).toBe(false);
    for (const n of ['Microsoft Office User', 'HP', 'python-docx', 'user', '', undefined])
      expect(namesSomeoneElse(n, ours)).toBe(false);
    expect(namesSomeoneElse('Folasade Bright', [null])).toBe(false);
  });
});
