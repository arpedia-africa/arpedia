import { describe, expect, it } from 'vitest';
import { change, compareChapter, detailChanges, detailText, joinChapter, moveChapter, newDesk, removeChapter, splitChapter, toSend, undo, wordsIn, type AuthorCopy, type Chapter } from './edit';

const ch = (uid: string, n: number, front = false): Chapter => ({
  key: uid,
  uid,
  title: uid.toUpperCase(),
  front,
  blocks: Array.from({ length: n }, (_, i) => ({ id: `${uid}${i}`, html: `<p>${uid} ${i}</p>`, edited: false, locked: false })),
});
const book = [ch('t', 1, true), ch('a', 3), ch('b', 2)];
const saved = new Map(book.flatMap(c => c.blocks.map(b => [b.id!, b.html] as const)));
const author: AuthorCopy = { chapters: book.map(c => ({ uid: c.uid!, ids: c.blocks.map(b => b.id!) })), html: {} };
const lines = (list: Chapter[], i: number, a = author) => compareChapter(list[i]!, list, saved, a).map(l => `${l.kind} ${l.html.replace(/<[^>]*>/g, '')}`);

describe('chapter changes', () => {
  it('moves, joins, splits and removes', () => {
    expect(moveChapter(book, 2, 1)!.map(c => c.key)).toEqual(['t', 'b', 'a']);
    expect(moveChapter(book, 0, -1)).toBeNull();
    expect(joinChapter(book, 2)![1]!.blocks).toHaveLength(5);
    expect(joinChapter(book, 0)).toBeNull();
    // A story chapter never joins an opening page: its words would stop counting.
    expect(joinChapter(book, 1)).toBeNull();
    const split = splitChapter(book, 1, 1, ' Half ')!;
    expect(split.map(c => [c.title, c.uid, c.blocks.length])).toEqual([['T', 't', 1], ['A', 'a', 1], ['Half', undefined, 2], ['B', 'b', 2]]);
    expect(splitChapter(book, 1, 0, 'x')).toBeNull();
    expect(splitChapter(book, 1, 3, 'x')).toBeNull();
    expect(removeChapter(book, 1)!.map(c => c.key)).toEqual(['t', 'b']);
    // The last real chapter stays; opening pages don't count.
    expect(removeChapter(book.slice(0, 2), 1)).toBeNull();
  });

  it('sends only what was rewritten', () => {
    const list = [{ ...ch('a', 2), blocks: [{ id: 'a0', html: '<p>New</p>', edited: true, locked: false }, { id: 'a1', html: '<p>a 1</p>', edited: false, locked: false }, { html: '<p>More</p>', edited: true, locked: false }] }];
    expect(toSend(list)).toEqual([{ uid: 'a', title: 'A', blocks: [{ id: 'a0', html: '<p>New</p>' }, { id: 'a1' }, { html: '<p>More</p>' }] }]);
  });

  it('counts words as they read', () => {
    expect(wordsIn([{ html: '<p>Rain &amp; wind, <b>all</b> night</p>', edited: false, locked: false }])).toBe(4);
  });
});

describe('compareChapter', () => {
  it('shows rewritten, new and removed paragraphs in place', () => {
    const a = { ...book[1]!, blocks: [{ ...book[1]!.blocks[0]!, html: '<p>New</p>', edited: true }, { html: '<p>Extra</p>', edited: true, locked: false }, book[1]!.blocks[2]!] };
    expect(lines([book[0]!, a, book[2]!], 1)).toEqual(['del a 0', 'ins New', 'del a 1', 'ins Extra', 'same a 2']);
  });
  it('does not call moved text a change', () => {
    expect(lines(joinChapter(book, 2)!, 1).every(l => l.startsWith('same'))).toBe(true);
    expect(lines(splitChapter(book, 1, 1, 'Half')!, 2)).toEqual(['same a 1', 'same a 2']);
  });
  it('compares saved edits with what the author sent', () => {
    const a: AuthorCopy = { chapters: author.chapters.map(c => (c.uid === 'b' ? { ...c, ids: ['bx', 'b0', 'b1'] } : c)), html: { a1: '<p>theirs</p>', bx: '<p>first</p>' } };
    expect(lines(book, 1, a)).toEqual(['same a 0', 'del theirs', 'ins a 1', 'same a 2']);
    expect(lines(book, 2, a)).toEqual(['del first', 'same b 0', 'same b 1']);
  });
});

describe('unsaved changes', () => {
  const details = { title: 'T', subtitle: '', description: '', genres: ['Fiction'], age: 'Everyone', content_notes: [] };
  it('keeps typing in one chapter as one change, and undoes one change at a time', () => {
    const start = newDesk(book, details, 'a');
    const moved = change(start, { text: 'Moved' }, { chapters: moveChapter(book, 2, 1)! });
    const once = change(moved, { text: 'Edited', group: 'text/a' }, { chapters: book });
    const twice = change(once, { text: 'Edited', group: 'text/a' }, { chapters: book.slice(0, 2) });
    expect(twice.log.map(l => l.text)).toEqual(['Moved', 'Edited']);
    expect(twice.epoch).toBe(moved.epoch);
    const back = undo(twice);
    expect(back.chapters.map(c => c.key)).toEqual(['t', 'b', 'a']);
    expect(undo(back)).toMatchObject({ chapters: book, log: [], hist: [] });
    expect(undo(start)).toBe(start);
  });
  it('names the details that changed', () => {
    const changed = detailChanges(details, { ...details, subtitle: 'S', content_notes: ['War'] });
    expect(changed).toEqual({ subtitle: 'S', content_notes: ['War'] });
    expect(detailText(changed)).toBe('Changed the subtitle, content notes');
  });
});
