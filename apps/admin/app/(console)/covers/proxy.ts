import { serverSupabase } from '@/lib/supabase/server';

/**
 * A book cover for the console, released or not. The api Worker checks the caller is staff; the
 * public cover route only serves covers readers can already see.
 */
export async function staffCover(req: Request, id: string, by: 'cover' | 'book') {
  const w = new URL(req.url).searchParams.get('w') ?? '480';
  if (!/^[0-9a-f-]{36}$/i.test(id) || !/^\d{3}$/.test(w)) return new Response(null, { status: 404 });
  const supabase = await serverSupabase();
  const {
    data: { session },
  } = await supabase.auth.getSession();
  if (!session) return new Response(null, { status: 401 });
  const r = await fetch(
    `${process.env.ARPEDIA_API_URL ?? 'http://127.0.0.1:8787'}/v1/books/staff-edit/cover/${by === 'book' ? 'book/' : ''}${id}?w=${w}`,
    { headers: { Authorization: `Bearer ${session.access_token}` }, cache: 'no-store' },
  ).catch(() => null);
  if (!r?.ok) return new Response(null, { status: r?.status ?? 502, headers: { 'Cache-Control': 'no-store' } });
  return new Response(r.body, {
    headers: {
      'Content-Type': r.headers.get('Content-Type') ?? 'application/octet-stream',
      'Cache-Control': r.headers.get('Cache-Control') ?? 'private, max-age=300',
      'X-Content-Type-Options': 'nosniff',
    },
  });
}
