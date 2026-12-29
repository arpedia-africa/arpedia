import { notFound } from 'next/navigation';
import { NoAccess } from '@/components/no-access';
import { canOpen } from '@/lib/nav';
import { requireStaff } from '@/lib/staff';
import { serverSupabase } from '@/lib/supabase/server';
import { AuthorsEditor, type ShelfAuthor } from './client';

const day = (iso: string) => new Date(iso).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });

/**
 * Edit the authors row on Home (flow 02): staff picks come first, then every author with a live book
 * fills the row on its own. A hidden author never shows.
 */
export default async function AuthorsRowPage() {
  const staff = await requireStaff();
  if (!canOpen('curation', staff.permissions))
    return <NoAccess page="curation" label="Discover curation" role={staff.role} />;
  const supabase = await serverSupabase();
  const { data: section } = await supabase
    .from('home_sections')
    .select('id, title, updated_at, editor:profiles!home_sections_updated_by_fkey(full_name)')
    .eq('key', 'authors')
    .maybeSingle();
  if (!section) notFound();

  const shelf = (table: 'shelf_items' | 'shelf_drafts') =>
    supabase
      .from(table)
      .select('item_id, position, excluded')
      .eq('section_id', section.id)
      .eq('item_type', 'author')
      .order('position');
  const [live, draft, books, classics] = await Promise.all([
    shelf('shelf_items'),
    shelf('shelf_drafts'),
    supabase.from('books').select('author_id').eq('status', 'live').limit(5000),
    supabase.rpc('get_classics'),
  ]);
  const failed = live.error ?? draft.error ?? books.error ?? classics.error;
  if (failed) throw failed;

  const house = (classics.data as { author_id?: string | null } | null)?.author_id;
  const counts = new Map<string, number>();
  for (const b of books.data ?? []) if (b.author_id !== house) counts.set(b.author_id, (counts.get(b.author_id) ?? 0) + 1);
  const ids = [...new Set([...counts.keys(), ...(live.data ?? []).map(r => r.item_id), ...(draft.data ?? []).map(r => r.item_id)])];
  const { data: people } = ids.length
    ? await supabase.from('profiles').select('id, full_name').in('id', ids)
    : { data: [] as { id: string; full_name: string }[] };
  const name = new Map((people ?? []).map(p => [p.id, p.full_name]));
  const toAuthor = (id: string, hidden = false): ShelfAuthor => ({
    id,
    name: name.get(id) ?? 'No longer an author',
    books: counts.get(id) ?? 0,
    hidden,
  });
  const list = (rows: { item_id: string; excluded: boolean }[] | null) => (rows ?? []).map(r => toAuthor(r.item_id, r.excluded));

  return (
    <AuthorsEditor
      sectionId={section.id}
      title={section.title}
      live={list(live.data)}
      draft={draft.data?.length ? list(draft.data) : null}
      automatic={[...counts.keys()]
        .map(id => toAuthor(id))
        .sort((a, b) => b.books - a.books || a.name.localeCompare(b.name))}
      edited={section.editor?.full_name ? `Last edited by ${section.editor.full_name}, ${day(section.updated_at)}` : null}
    />
  );
}
