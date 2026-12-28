import { serverSupabase } from '@/lib/supabase/server';

const n0 = (n: number) => n.toLocaleString('en-NG');

interface Changes {
  arrangement: boolean;
  gone: { chapter_uid: string; title: string; paid_readers: number }[];
  added: { chapter_uid: string; title: string }[];
  renamed: { chapter_uid: string; old: string; title: string }[];
  moved: { chapter_uid: string; title: string }[];
}

const names = (l: { title: string }[]) => l.map(c => `“${c.title}”`).join(', ');

/**
 * What an update does to the chapter list, in review (flow 12): chapters taken out or joined, added,
 * renamed and moved, with a warning when readers paid for one that goes. Nothing when the list is the
 * same.
 */
export async function ChapterChanges({ revisionId }: { revisionId: string }) {
  const supabase = await serverSupabase();
  const { data, error } = await supabase.rpc('admin_chapter_changes', { p_rev: revisionId });
  if (error)
    return (
      <div className="note warn" role="alert">
        <span className="grow">
          <b>The chapter changes could not be loaded</b>
          <span>Reload before you publish, so you can see which chapters go.</span>
        </span>
      </div>
    );
  const c = data as unknown as Changes | null;
  if (!c || !(c.gone.length || c.added.length || c.renamed.length || c.moved.length)) return null;
  const paid = c.gone.filter(g => g.paid_readers > 0);
  const readers = Math.max(0, ...paid.map(g => g.paid_readers));
  const rows = [
    ['Removed or joined', names(c.gone)],
    ['New', names(c.added)],
    ['Renamed', c.renamed.map(r => `“${r.old}” to “${r.title}”`).join(', ')],
    ['Moved', names(c.moved)],
  ].filter(([, v]) => v);
  return (
    <div className="panel">
      <div className="panel__head">
        <h2>Chapter changes</h2>
      </div>
      <div className="panel__body">
        {paid.length > 0 && (
          <div className="note warn" role="alert">
            <span className="grow">
              <b>{`Readers paid for ${paid.length === 1 ? 'a chapter that goes' : `${paid.length} chapters that go`}`}</b>
              <span>
                {`${paid.map(g => `“${g.title}” (${n0(g.paid_readers)})`).join(', ')}. If its text is now in another chapter, ${readers === 1 ? 'that reader gets' : 'those readers get'} that chapter. If the text is removed, they lose it.`}
              </span>
            </span>
          </div>
        )}
        <dl className="kv">
          {rows.map(([k, v]) => (
            <div key={k} style={{ display: 'contents' }}>
              <dt>{k}</dt>
              <dd>{v}</dd>
            </div>
          ))}
        </dl>
      </div>
    </div>
  );
}
