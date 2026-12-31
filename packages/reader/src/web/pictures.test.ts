import { describe, expect, it, vi } from 'vitest';
import { LATE, makePictures } from './pictures';

let n = 0;
URL.createObjectURL = () => `blob:null/${++n}`;
const revoked = vi.fn();
URL.revokeObjectURL = revoked;
const html = (...p: string[]) => p.map((x) => `<p>a</p><img src="${x}" alt="x"/>`).join('');

describe('pictures', () => {
  it('puts in those that are here and leaves a place for the late ones', async () => {
    const read = vi.fn((p: string) =>
      p === 'img/c1-1.jpg' ? Promise.resolve(new Uint8Array(1)) : new Promise<null>(() => {}),
    );
    const out = await makePictures(read, 20).place(html('img/c1-1.jpg', 'img/c1-2.png'), 'c1.full.xhtml');
    expect(out).toMatch(/<img src="blob:null\/\d+" alt="x"\/>/);
    expect(out).toMatch(new RegExp(`<img src="data:image/gif[^"]+" ${LATE}="img/c1-2.png" alt="x"/>`));
    // Asked for together, not one after the other.
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('a picture that fails keeps its place and never stops the text', async () => {
    const p = makePictures(() => Promise.reject(new Error('offline')), 1000);
    const t = Date.now();
    expect(await p.place(html('img/c1-1.jpg'), 'c1.full.xhtml')).toContain(`${LATE}="img/c1-1.jpg"`);
    expect(Date.now() - t).toBeLessThan(500);
  });

  it('leaves other html alone', async () => {
    const p = makePictures(() => Promise.resolve(null));
    expect(await p.place('<p>no pictures</p>', 'c1.full.xhtml')).toBe('<p>no pictures</p>');
  });

  it('drops a picture with the last chapter that shows it', async () => {
    revoked.mockClear();
    const p = makePictures(() => Promise.resolve(new Uint8Array(1)));
    await p.place(html('img/c1-1.jpg'), 'c1.full.xhtml');
    await p.place(html('img/c1-1.jpg'), 'c2.full.xhtml');
    p.release('c1.full.xhtml');
    await Promise.resolve();
    expect(revoked).not.toHaveBeenCalled();
    p.release('c2.full.xhtml');
    await new Promise((r) => setTimeout(r, 0));
    expect(revoked).toHaveBeenCalledTimes(1);
  });
});
