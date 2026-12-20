import { NextResponse } from 'next/server';
import { serverSupabase } from '@/lib/supabase/server';

const UUID = /^[0-9a-f-]{36}$/i;

/** ID document (flow 13 rule 22): the api Worker checks the role (Finance, Super admin), opens the sealed file and streams it. */
export async function GET(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  if (!UUID.test(id)) return NextResponse.json({ error: 'Not found' }, { status: 404 });
  const supabase = await serverSupabase();
  const {
    data: { session },
  } = await supabase.auth.getSession();
  if (!session) return NextResponse.redirect(new URL('/sign-in', req.url));
  const r = await fetch(`${process.env.ARPEDIA_API_URL ?? 'http://127.0.0.1:8787'}/v1/earnings/bank-accounts/${id}/document`, {
    headers: { Authorization: `Bearer ${session.access_token}` },
    cache: 'no-store',
  }).catch(() => null);
  if (!r || !r.ok) return NextResponse.redirect(new URL(`/bank-accounts/${id}?document=failed`, req.url));
  return new Response(r.body, {
    headers: {
      'Content-Type': r.headers.get('Content-Type') ?? 'application/octet-stream',
      'Content-Disposition': r.headers.get('Content-Disposition') ?? 'inline',
      'Cache-Control': 'private, no-store',
      'X-Content-Type-Options': 'nosniff',
    },
  });
}
