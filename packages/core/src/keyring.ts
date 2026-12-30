// Flow 04 rule 4 · the keys of one open book, as they arrive. The first chapter's key is unsealed
// first so its text can show; the others follow behind it. Until they are in, `has` already says yes
// for them (the server released them, so no card may ask for credits) and `settled` waits for them.
// `whole` is false meanwhile: a half-filled set is never kept for offline reading.

export interface Sealed {
  id: string;
  key: string;
}

export class KeyRing {
  private keys = new Map<string, Uint8Array>();
  private coming = new Set<string>();
  private rest: Promise<void> = Promise.resolve();
  /** Answers are taken in one at a time, each whole before the next. */
  private turn: Promise<void> = Promise.resolve();
  /** Counts key changes, so an answer that was asked for earlier can't undo a later one. */
  private step = 0;
  private added = new Map<string, number>();
  private forgotten = new Map<string, number>();

  constructor(private unseal: (sealed: string) => Promise<Uint8Array>) {}

  /** Call before asking the server; pass the number to `put` with the answer. */
  ask(): number {
    return ++this.step;
  }

  /**
   * Take an answer in. Resolves once the `first` keys are here; `rest` resolves with the others.
   * `merge` adds to what is held (after an unlock); otherwise the answer replaces it, except for
   * keys added since it was asked for.
   */
  put(
    sealed: Sealed[],
    asked: number,
    how: { merge?: boolean; first?: string[] } = {},
  ): Promise<{ rest: Promise<void> }> {
    const mine = this.turn.then(() => this.takeIn(sealed, asked, how));
    this.turn = mine.then((x) => x.rest).catch(() => undefined);
    return mine;
  }

  private async takeIn(
    sealed: Sealed[],
    asked: number,
    { merge = false, first }: { merge?: boolean; first?: string[] },
  ): Promise<{ rest: Promise<void> }> {
    const now = first ? sealed.filter((k) => first.includes(k.id)) : sealed;
    const later = first ? sealed.filter((k) => !first.includes(k.id)) : [];
    const open = (list: Sealed[]) =>
      Promise.all(list.map(async (k) => [k.id, await this.unseal(k.key)] as const));
    const take = (got: (readonly [string, Uint8Array])[]) => {
      for (const [id, key] of got) {
        if ((this.forgotten.get(id) ?? 0) > asked) continue;
        this.keys.set(id, key);
        if (merge) this.added.set(id, ++this.step);
      }
    };
    const got = await open(now);
    if (!merge) this.keys = new Map([...this.keys].filter(([id]) => (this.added.get(id) ?? 0) > asked));
    take(got);
    this.coming = new Set(later.map((k) => k.id).filter((id) => (this.forgotten.get(id) ?? 0) <= asked));
    this.rest = later.length
      ? open(later)
          .then(take)
          .finally(() => this.coming.clear())
      : Promise.resolve();
    this.rest.catch(() => undefined); // whoever needs it awaits it
    return { rest: this.rest };
  }

  /** Held, or released and on its way. */
  has(id: string): boolean {
    return this.keys.has(id) || this.coming.has(id);
  }

  get(id: string): Uint8Array | undefined {
    return this.keys.get(id);
  }

  /** Waits for this key when it is still being unsealed. */
  async settled(id: string): Promise<void> {
    if (this.coming.has(id)) await this.rest.catch(() => undefined);
  }

  /** Every released key is here: only then may the set be kept on the phone. */
  get whole(): boolean {
    return this.coming.size === 0;
  }

  /** Undo (rule 59): true when the key was held. */
  forget(id: string): boolean {
    this.forgotten.set(id, ++this.step);
    this.added.delete(id);
    const was = this.coming.delete(id);
    return this.keys.delete(id) || was;
  }

  /** The keys kept on the phone from an earlier session. */
  load(keys: Iterable<[string, Uint8Array]>) {
    this.keys = new Map(keys);
  }

  entries(): [string, Uint8Array][] {
    return [...this.keys];
  }
}
