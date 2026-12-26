import { useMemo, type ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import { ClassicCoversProvider } from '@arpedia/ui';
import { useSession } from '../../features/01/session';
import { coverUri } from './cover';
import { supabase } from './supabase';

interface Classics {
  /** The house author ("Arpedia") every classic belongs to. */
  author_id: string | null;
  covers: string[];
}

function useClassics() {
  const session = useSession();
  return useQuery({
    queryKey: ['classics'],
    enabled: !!session,
    staleTime: 1000 * 60 * 5,
    queryFn: async () => {
      const { data, error } = await supabase.rpc('get_classics');
      if (error) throw error;
      return data as unknown as Classics | null;
    },
  }).data;
}

/** Tags Arpedia Classics on every cover in the app, whichever screen or RPC it came from. */
export function ClassicsProvider({ children }: { children: ReactNode }) {
  const covers = useClassics()?.covers;
  const set = useMemo(
    () => new Set((covers ?? []).map((k) => coverUri(k)).filter((u): u is string => !!u)),
    [covers],
  );
  return <ClassicCoversProvider value={set}>{children}</ClassicCoversProvider>;
}

/** Arpedia itself, not a person: no tips and no messages. */
export function useIsHouseAuthor(authorId: string | null | undefined): boolean {
  const house = useClassics()?.author_id;
  return !!house && house === authorId;
}
