// Who a manuscript says made it (docs/prd/12-book-pipeline.md rule 35b): the names and dates Word and
// EPUB editors save inside the file. Shown to staff beside the uploader; never trusted for anything.
import { Element, type ChildNode } from 'domhandler';
import { unzipSync } from 'fflate';
import { parseDocument } from 'htmlparser2';
import { textOf } from './epub';

export interface FileDetails {
  author?: string;
  title?: string;
  publisher?: string;
  saved_by?: string;
  /** ISO time of the last save, when the file has a readable one. */
  saved_at?: string;
  /** The file could not be read; kept so it is tried once. */
  unreadable?: true;
}

const PART_MAX = 1024 * 1024;
const local = (name: string) => name.slice(name.indexOf(':') + 1);

function first(nodes: ChildNode[], name: string): Element | null {
  for (const n of nodes) {
    if (!(n instanceof Element)) continue;
    if (local(n.name) === name) return n;
    const deep = first(n.children, name);
    if (deep) return deep;
  }
  return null;
}

function parts(data: Uint8Array, want: (name: string) => boolean): Record<string, string> {
  // Only the few small parts asked for are unpacked, whatever else the file holds.
  const files = unzipSync(data, { filter: (f) => f.originalSize <= PART_MAX && want(f.name) });
  return Object.fromEntries(Object.entries(files).map(([k, v]) => [k, new TextDecoder().decode(v)]));
}

/** Null when the file can't be read; an empty object when it names nobody. */
export function fileDetails(data: Uint8Array, type: string): FileDetails | null {
  if (type !== 'docx' && type !== 'epub') return null;
  try {
    const docx = type === 'docx';
    const files = parts(data, (n) =>
      docx
        ? n === 'docProps/core.xml' || n === 'docProps/app.xml'
        : n === 'META-INF/container.xml' || /\.opf$/i.test(n),
    );
    const doc = (path: string | undefined) =>
      path && files[path] ? parseDocument(files[path], { xmlMode: true }).children : [];
    const text = (nodes: ChildNode[], name: string) => {
      const el = first(nodes, name);
      return el ? textOf(el.children).slice(0, 200) || undefined : undefined;
    };
    let raw: Record<Exclude<keyof FileDetails, 'unreadable'>, string | undefined>;
    if (docx) {
      const [core, app] = [doc('docProps/core.xml'), doc('docProps/app.xml')];
      raw = {
        author: text(core, 'creator'),
        title: text(core, 'title'),
        publisher: text(app, 'Company'),
        saved_by: text(core, 'lastModifiedBy'),
        saved_at: text(core, 'modified'),
      };
    } else {
      const opf = doc(first(doc('META-INF/container.xml'), 'rootfile')?.attribs['full-path']);
      const metas: Element[] = [];
      const walk = (nodes: ChildNode[]) => {
        for (const n of nodes)
          if (n instanceof Element) {
            if (local(n.name) === 'meta') metas.push(n);
            walk(n.children);
          }
      };
      walk(opf);
      const modified = metas.find((m) => m.attribs.property === 'dcterms:modified');
      raw = {
        author: text(opf, 'creator'),
        title: text(opf, 'title'),
        publisher: text(opf, 'publisher'),
        saved_by: undefined,
        saved_at: modified ? textOf(modified.children) : undefined,
      };
    }
    const at = raw.saved_at ? new Date(raw.saved_at) : null;
    raw.saved_at = at && !Number.isNaN(at.getTime()) ? at.toISOString() : undefined;
    return Object.fromEntries(Object.entries(raw).filter(([, v]) => v)) as FileDetails;
  } catch {
    return null;
  }
}

/** Names that say which program or shared computer wrote the file, not who. */
const NOBODY =
  /^(unknown|author|user|admin(istrator)?|owner|guest|home|pc|hp|dell|lenovo|acer|asus|windows( user)?|microsoft( office)?( user)?|apple|calibre.*|python-docx|apache poi|un-named|unnamed|wps.*|google docs|pandoc|arpedia.*|n\/a|-+)$/i;
const nameParts = (s: string) =>
  s
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((w) => w.length > 2);

/** True when the file names a person who shares no name with anyone the book belongs to. */
export function namesSomeoneElse(inFile: string | undefined, people: (string | null | undefined)[]): boolean {
  const name = inFile?.trim();
  if (!name || NOBODY.test(name) || !/\p{L}/u.test(name)) return false;
  const got = nameParts(name);
  const ours = new Set(people.flatMap((p) => nameParts(p ?? '')));
  return got.length > 0 && ours.size > 0 && !got.some((w) => ours.has(w));
}
