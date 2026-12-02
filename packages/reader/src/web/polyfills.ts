// Fallbacks for the reader WebView on older Android phones. foliate-js parses EPUB metadata with
// Object.groupBy and Map.groupBy, which only exist from Chrome/WebView 117 (2023). Many readers'
// phones run an older system WebView (GitHub's API 34 emulator ships 113), and there the reader
// threw before the first page, so every book showed "This book couldn't be opened".
// esbuild's `target` only rewrites syntax, never adds missing functions, so they are added here.
// Imported first in main.ts; each one is only installed when the WebView lacks it.

type KeyFn<T, K> = (item: T, index: number) => K;

export function groupByObject<T>(items: Iterable<T>, keyOf: KeyFn<T, PropertyKey>): Record<PropertyKey, T[]> {
  const out = Object.create(null) as Record<PropertyKey, T[]>;
  let i = 0;
  for (const item of items) {
    const key = keyOf(item, i++);
    const list = out[key];
    if (list) list.push(item);
    else out[key] = [item];
  }
  return out;
}

export function groupByMap<T, K>(items: Iterable<T>, keyOf: KeyFn<T, K>): Map<K, T[]> {
  const out = new Map<K, T[]>();
  let i = 0;
  for (const item of items) {
    const key = keyOf(item, i++);
    const list = out.get(key);
    if (list) list.push(item);
    else out.set(key, [item]);
  }
  return out;
}

/** Adds what this WebView is missing; returns the names it added (for tests). */
export function installPolyfills(objectCtor: object = Object, mapCtor: object = Map): string[] {
  const added: string[] = [];
  const add = (target: object, name: string, value: unknown) => {
    if (typeof (target as { groupBy?: unknown }).groupBy === 'function') return;
    Object.defineProperty(target, 'groupBy', { value, configurable: true, writable: true });
    added.push(name);
  };
  add(objectCtor, 'Object.groupBy', groupByObject);
  add(mapCtor, 'Map.groupBy', groupByMap);
  return added;
}

installPolyfills();
