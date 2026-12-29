import { serverSupabase } from '@/lib/supabase/server';
import type { Supa } from '../shared';
import { NewBookForm, type Author } from './client';

const AV = ['r', 'g', 'b', 'o', 'm', 't', 'n', 'k'];
const avClass = (id: string) => {
  let h = 0;
  for (const ch of id) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return AV[h % AV.length]!;
};

/** Every genre a live or scheduled book has. */
async function allGenres(supabase: Supa) {
  const { data } = await supabase.from('books').select('genres').in('status', ['live', 'scheduled']).limit(500);
  return [...new Set((data ?? []).flatMap(b => b.genres ?? []))].sort();
}

/**
 * Upload a book (s-book-new, rule 51): staff upload on an author's behalf; `q` searches authors.
 * `?classic=1` uploads to Arpedia Classics, under the Arpedia account.
 */
export default async function NewBookPage({
  searchParams,
}: {
  searchParams: Promise<{ q?: string; classic?: string }>;
}) {
  const { q = '', classic } = await searchParams;
  const supabase = await serverSupabase();
  if (classic) {
    const [{ data, error }, genres] = await Promise.all([supabase.rpc('get_classics'), allGenres(supabase)]);
    if (error) throw error;
    const id = (data as { author_id?: string | null } | null)?.author_id;
    if (id)
      return (
        <NewBookForm
          key="classic"
          q=""
          authors={[]}
          genres={genres}
          classic={{ id, name: 'Arpedia', handle: '', live: 0, av: avClass(id) }}
        />
      );
  }
  let query = supabase.from('profiles').select('id, full_name, username').eq('is_author', true);
  const term = q.trim().replace(/[%_,()]/g, ' ');
  if (term) query = query.or(`full_name.ilike.%${term}%,username.ilike.%${term}%`);
  const [{ data: people, error }, genres] = await Promise.all([
    query.order('full_name').limit(6),
    allGenres(supabase),
  ]);
  if (error) throw error;
  const ids = (people ?? []).map(p => p.id);
  const { data: live } = ids.length
    ? await supabase.from('books').select('author_id').eq('status', 'live').in('author_id', ids)
    : { data: [] };
  const counts = new Map<string, number>();
  for (const b of live ?? []) counts.set(b.author_id, (counts.get(b.author_id) ?? 0) + 1);
  const authors: Author[] = (people ?? []).map(p => ({
    id: p.id,
    name: p.full_name,
    handle: p.username ? `@${p.username}` : '',
    live: counts.get(p.id) ?? 0,
    av: avClass(p.id),
  }));
  return <NewBookForm key="book" q={q} authors={authors} genres={genres} />;
}
