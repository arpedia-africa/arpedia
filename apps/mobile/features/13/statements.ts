// Flow 13 rule 26 (spec check 13-9): the author's copy of a cycle statement appears on
// s-studio-royalties once that month is paid (open question 8: PDF in Studio earnings). The PDF
// opens through a 5-minute link that needs no sign-in (POST /v1/earnings/statements/:id/link), so
// the phone's PDF viewer or browser can show it.
import { useQuery } from '@tanstack/react-query';
import { Linking } from 'react-native';
import { supabase } from '@/lib/supabase';
import { isNetworkError } from '../01/session';

const api = process.env.EXPO_PUBLIC_API_URL ?? '';

/** Cycle statements of paid months, by month ("2026-10"). `my_statements` lists only those. */
export function useMyStatements(uid: string | undefined) {
  return useQuery({
    queryKey: ['my-statements', uid],
    enabled: !!uid,
    retry: (n, e) => n < 2 && isNetworkError(e),
    queryFn: async () => {
      const { data, error } = await supabase.rpc('my_statements');
      if (error) throw error;
      const byMonth = new Map<string, string>();
      for (const s of data ?? []) {
        // newest first: keep the first one per month
        if (s.kind === 'cycle' && s.month && !byMonth.has(s.month.slice(0, 7)))
          byMonth.set(s.month.slice(0, 7), s.id);
      }
      return byMonth;
    },
  });
}

export class StatementError extends Error {}

/** Ask for the short link and hand it to the phone. Throws StatementError with a plain line. */
export async function openStatement(id: string) {
  const { data } = await supabase.auth.getSession();
  const token = data.session?.access_token;
  if (!token || !api) throw new StatementError('Sign in again to open your statement.');
  let res: Response;
  try {
    res = await fetch(`${api}/v1/earnings/statements/${id}/link`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
    });
  } catch {
    throw new StatementError('You’re offline. Connect to open your statement.');
  }
  if (!res.ok) throw new StatementError('Couldn’t open your statement. Try again.');
  const { url } = (await res.json()) as { url: string };
  await Linking.openURL(url);
}
