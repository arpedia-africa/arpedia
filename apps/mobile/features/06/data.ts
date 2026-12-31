import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { AvatarTone } from '@arpedia/ui';
import { tabBadgeLabel, type Database } from '@arpedia/core';
import { supabase } from '@/lib/supabase';
import { useAskPush } from '../15/push';
import { useTrack } from './analytics';

// Flow 06 server data: inbox rows, filter counts, Mark all read (RPCs in 20261119000600_06_community).

export type InboxFilter = 'all' | 'unread' | 'groups';
export type InboxRow = Database['public']['Functions']['get_inbox']['Returns'][number];
export interface InboxCounts {
  all: number;
  unread: number;
  groups: number;
  /** Community tab badge: unread conversations that aren't muted. */
  tab: number;
  muted_unread: number;
}

export const inboxKey = (filter: InboxFilter) => ['community', 'inbox', filter] as const;
export const countsKey = ['community', 'inbox-counts'] as const;

/** No Realtime: the inbox refreshes on focus and every 20 s while it is open (flow 06 Notes). */
const POLL_MS = 20_000;

export function useInbox(filter: InboxFilter) {
  return useQuery({
    queryKey: inboxKey(filter),
    queryFn: async () => {
      const { data, error } = await supabase.rpc('get_inbox', { p_filter: filter, p_limit: 100 });
      if (error) throw error;
      return data;
    },
    refetchInterval: POLL_MS,
  });
}

async function fetchCounts() {
  const { data, error } = await supabase.rpc('get_inbox_counts');
  if (error) throw error;
  return data as unknown as InboxCounts;
}

export function useInboxCounts() {
  return useQuery({ queryKey: countsKey, queryFn: fetchCounts, refetchInterval: POLL_MS });
}

/** Community tab badge (rule 5): unread conversations, muted excluded, "9+" cap. Same cache as the
 * inbox counts; outside Community it refreshes every minute and when the app comes back. */
export function useCommunityBadge(): string | undefined {
  const q = useQuery({ queryKey: countsKey, queryFn: fetchCounts, refetchInterval: 60_000 });
  const n = q.data?.tab ?? 0;
  return n > 0 ? tabBadgeLabel(n) : undefined;
}

export function useMarkAllRead() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async () => {
      const { error } = await supabase.rpc('mark_all_read');
      if (error) throw error;
    },
    onSuccess: () => qc.invalidateQueries({ queryKey: ['community'] }),
  });
}

export type Community = Database['public']['Functions']['search_communities']['Returns'][number];

/** Public communities; the query (2+ characters) is debounced by the caller. */
export function useCommunities(q: string, type: string, enabled = true) {
  return useQuery({
    enabled,
    queryKey: ['community', 'discover', q, type],
    queryFn: async () => {
      const { data, error } = await supabase.rpc('search_communities', {
        p_q: q.length >= 2 ? q : undefined,
        p_type: type,
        p_limit: 50,
      });
      if (error) throw error;
      return data;
    },
    placeholderData: (prev) => prev,
  });
}

/** Join adds the user as member and puts the community in the inbox; it doesn't open the chat. */
export function useJoin() {
  const qc = useQueryClient();
  const askPush = useAskPush();
  const track = useTrack();
  return useMutation({
    mutationFn: async (group: string) => {
      const { error } = await supabase.rpc('join_group', { p_group: group });
      if (error) throw error;
    },
    onSuccess: (_d, group) => {
      askPush('join');
      const row = qc
        .getQueriesData<Community[]>({ queryKey: ['community', 'discover'] })
        .flatMap(([, d]) => d ?? [])
        .find((g) => g.id === group);
      track('group_joined', { group_kind: row?.kind ?? 'unknown', source: 'discover' });
      return qc.invalidateQueries({ queryKey: ['community'] });
    },
  });
}

const TONES: AvatarTone[] = ['n', 'm', 'o', 'b', 'k', 't', 'g', 'r'];

/** A stable avatar tone per conversation (the prototype colours each one differently). */
export function toneFor(id: string): AvatarTone {
  let h = 0;
  for (let i = 0; i < id.length; i++) h = (h * 31 + id.charCodeAt(i)) >>> 0;
  return TONES[h % TONES.length]!;
}
