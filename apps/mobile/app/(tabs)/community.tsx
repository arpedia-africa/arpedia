import { useCallback, useState } from 'react';
import { router, useFocusEffect, useIsFocused } from 'expo-router';
import { Btn, Screen, Sheet, useTheme, useToast } from '@arpedia/ui';
import { groupTypeLabel, memberCount, readingTogetherLine } from '@arpedia/core';
import { coverUri } from '@/lib/cover';
import {
  CommunityFoot,
  CommunityHero,
  CommunitySkeleton,
  GroupsToJoin,
  InboxError,
  InboxSection,
  NewReaderIntro,
  ReadingTogether,
  TogetherNone,
  type InboxRowView,
  type TogetherRowView,
} from '../../features/06/InboxViews';
import { OptionList } from '../../features/06/SheetViews';
import {
  toneFor,
  useCommunities,
  useInbox,
  useInboxCounts,
  useJoin,
  useMarkAllRead,
  type InboxRow,
} from '../../features/06/data';
import { useInboxLive } from '../../features/06/inboxLive';
import {
  coverToneFor,
  startsLabel,
  useMyRooms,
  useRoomHeaders,
  type Room,
  type RoomRow,
} from '../../features/07/data';
import { useTrack } from '../../features/06/analytics';
import { useTrack as useAuthorsTrack } from '../../features/08/analytics';
import { useHome, type HomeBook } from '../../features/02/home';
import { useFlag } from '../../features/16/config';

/** Rows shown before "Show all" and "See all". */
const ROOMS_SHOWN = 3;
const ROWS_SHOWN = 5;
/** Dots on one room's bar: enough to see the group, few enough to tell apart. */
const DOTS = 8;

/** Last message as "Sender: text", or the kind and size of a quiet group. */
function rowSub(r: InboxRow): string {
  if (!r.last_sender)
    return r.kind === 'dm' ? 'No messages yet' : `${groupTypeLabel(r.kind)} · ${members(r.member_count)}`;
  const text =
    r.last_state === 'deleted'
      ? 'This message was deleted'
      : r.last_state === 'removed'
        ? 'Removed by a moderator'
        : r.last_kind === 'quote'
          ? 'shared a highlight'
          : (r.last_body ?? '');
  return `${r.last_sender}: ${text.replace(/\s+/g, ' ')}`;
}

const members = (n: number) => `${memberCount(n)} member${n === 1 ? '' : 's'}`;

function toRowView(r: InboxRow): InboxRowView {
  return {
    id: r.group_id,
    name: r.name,
    tone: toneFor(r.group_id),
    avatarUrl: r.avatar_url,
    person: r.kind === 'dm',
    author: r.is_author,
    sub: rowSub(r),
    unread: r.unread_count,
    muted: r.muted,
  };
}

/** Conversations with new messages first; the server's order (newest activity) inside each half. */
function unreadFirst(rows: InboxRow[]): InboxRow[] {
  const fresh = (r: InboxRow) => r.unread_count > 0 && !r.muted;
  return [...rows.filter(fresh), ...rows.filter((r) => !fresh(r))];
}

function toTogether(r: RoomRow, room: Room | undefined, inbox: InboxRow | undefined): TogetherRowView {
  const scheduled = r.state === 'scheduled';
  // The header lists the reader first; rooms over 100 people send no list.
  const others = room && !room.large ? room.header.slice(1) : null;
  const mine = room ? room.my_percent : Number(r.my_percent);
  return {
    id: r.room_id,
    name: r.name,
    book: r.book.title,
    tone: coverToneFor(r.book.id),
    coverUrl: coverUri(r.book.cover_key),
    mine: scheduled ? 0 : mine,
    others: scheduled ? [] : (others ?? []).slice(0, DOTS).map((m) => m.percent),
    line: scheduled
      ? `${startsLabel(r.starts_at)}. ${members(r.member_count)}.`
      : readingTogetherLine(
          { percent: mine, finished: room?.my_finished ?? false },
          others,
          room?.join_policy === 'anyone' ? 'reader' : 'friend',
        ),
    unread: inbox?.unread_count ?? 0,
    muted: inbox?.muted ?? false,
  };
}

/** s-community: what you are reading with others, your groups, then private messages. */
export default function Community() {
  const { s } = useTheme();
  const toast = useToast();
  const track = useTrack();
  const trackAuthors = useAuthorsTrack();
  const [sheet, setSheet] = useState(false);
  const [all, setAll] = useState({ groups: false, dms: false });
  // Reading rooms hide while the reading_rooms flag is off (flow 16 rule 27).
  const roomsOn = useFlag('reading_rooms', true);
  const inbox = useInbox('all');
  const counts = useInboxCounts();
  const rooms = useMyRooms(roomsOn);
  const markAll = useMarkAllRead();
  const join = useJoin();
  const { refetch: refetchInbox } = inbox;
  const { refetch: refetchCounts } = counts;
  const { refetch: refetchRooms } = rooms;

  // No Realtime: refresh whenever the tab comes back into view.
  useFocusEffect(
    useCallback(() => {
      void refetchInbox();
      void refetchCounts();
      if (roomsOn) void refetchRooms();
      track('community_opened', { source: 'tab' });
    }, [refetchInbox, refetchCounts, refetchRooms, roomsOn, track]),
  );

  const rows = inbox.data ?? [];
  const byId = new Map(rows.map((r) => [r.group_id, r]));
  // 06-12: new messages refresh the lists while the tab is open (the 20 s poll stays as fallback).
  const focused = useIsFocused();
  useInboxLive(
    rows.map((r) => r.group_id),
    focused,
  );

  const mine = roomsOn ? (rooms.data ?? []) : [];
  const live = mine.filter((r) => r.state !== 'ended');
  const shown = live.slice(0, ROOMS_SHOWN);
  const headers = useRoomHeaders(shown.map((r) => r.room_id));
  // A room is listed under Reading together only; with rooms off (or not loaded) it stays a group.
  const known = new Set(mine.map((r) => r.room_id));
  const groups = unreadFirst(rows.filter((r) => r.kind !== 'dm' && !known.has(r.group_id)));
  const dms = unreadFirst(rows.filter((r) => r.kind === 'dm'));
  // Offline without a saved rooms list, the saved conversations still show.
  const loading = inbox.isPending || (roomsOn && rooms.isPending && rooms.fetchStatus !== 'paused');
  const failed = inbox.isError && !inbox.data;
  // Everyone is in the official channels; they don't make a reader "active".
  const joinedAny = groups.some((r) => r.kind !== 'official') || dms.length > 0 || mine.length > 0;
  const isNew = !loading && !failed && !joinedAny;

  const suggestions = useCommunities('', 'all', isNew);
  const toJoin = (suggestions.data ?? []).filter((g) => !g.joined && g.kind !== 'official').slice(0, 4);
  const home = useHome(isNew);
  const sample = home.data?.sections
    .filter((x) => x.key === 'top10' || x.key === 'trending' || x.key === 'classics')
    .flatMap((x) => x.items as HomeBook[])[0];

  const openDiscover = () => router.push('/discover');
  const start = () => router.push('/create-room');
  const code = () => router.push('/join-code');
  const fromSheet = (go: () => void) => () => {
    setSheet(false);
    go();
  };
  const openKind = (id: string, kind: string) =>
    kind === 'room'
      ? router.push({ pathname: '/room/[id]', params: { id } })
      : kind === 'author'
        ? router.push({ pathname: '/community/[id]', params: { id } })
        : router.push(`/chat/${id}`);
  // Rule 2: author communities open s-author-community and a DM with an author s-dm (flow 08, paid
  // messages); every other group opens its chat.
  const open = (id: string) => {
    const r = byId.get(id);
    if (r?.kind === 'dm' && r.is_author && r.other_user_id)
      router.push({ pathname: '/dm/[id]', params: { id: r.other_user_id } });
    else openKind(id, r?.kind ?? 'club');
  };
  const doJoin = (id: string) =>
    join.mutate(id, {
      onSuccess: () => {
        if (toJoin.find((g) => g.id === id)?.kind === 'author')
          trackAuthors('author_community_joined', { group_id: id, source: 'discover' });
      },
      onError: () => toast({ message: "Couldn't join. Try again." }),
    });
  const markRead =
    (counts.data?.unread ?? 0) > 0 && !markAll.isPending
      ? () =>
          markAll.mutate(undefined, {
            onError: () => toast({ message: "Couldn't mark them read. Try again." }),
          })
      : undefined;

  const groupList = groups.length ? (
    <InboxSection
      title="Your groups"
      rows={(all.groups ? groups : groups.slice(0, ROWS_SHOWN)).map(toRowView)}
      total={groups.length}
      onOpen={(r) => open(r.id)}
      onShowAll={() => setAll((a) => ({ ...a, groups: true }))}
      onMarkAll={markRead}
    />
  ) : null;

  return (
    <Screen
      top="org"
      contentStyle={{ paddingBottom: s(28) }}
      footer={
        isNew || loading ? undefined : (
          <CommunityFoot>
            <Btn
              label={roomsOn ? 'Find or start a group' : 'Find a group'}
              block
              onPress={roomsOn ? () => setSheet(true) : openDiscover}
            />
          </CommunityFoot>
        )
      }
    >
      <CommunityHero />
      {loading ? (
        <CommunitySkeleton />
      ) : failed ? (
        <InboxError
          onRetry={() => {
            void inbox.refetch();
            if (roomsOn) void rooms.refetch();
          }}
        />
      ) : isNew ? (
        <>
          {roomsOn ? (
            <NewReaderIntro
              book={
                sample && {
                  title: sample.title,
                  tone: coverToneFor(sample.id),
                  uri: coverUri(sample.cover_key),
                }
              }
              onStart={start}
              onCode={code}
            />
          ) : null}
          {toJoin.length ? (
            <GroupsToJoin
              rows={toJoin.map((g) => ({
                id: g.id,
                name: g.name,
                tone: toneFor(g.id),
                avatarUrl: g.avatar_url,
                sub: members(g.member_count),
              }))}
              joining={join.isPending ? join.variables : undefined}
              onOpen={(id) => openKind(id, toJoin.find((g) => g.id === id)?.kind ?? 'club')}
              onJoin={doJoin}
              onSeeAll={openDiscover}
            />
          ) : null}
          {groupList}
        </>
      ) : (
        <>
          {shown.length ? (
            <ReadingTogether
              rows={shown.map((r, i) => toTogether(r, headers[i]?.data, byId.get(r.room_id)))}
              onOpen={(id) => openKind(id, 'room')}
              onSeeAll={mine.length > shown.length ? () => router.push('/rooms') : undefined}
            />
          ) : null}
          {groupList}
          {dms.length ? (
            <InboxSection
              title="Private messages"
              rows={(all.dms ? dms : dms.slice(0, ROWS_SHOWN)).map(toRowView)}
              total={dms.length}
              onOpen={(r) => open(r.id)}
              onShowAll={() => setAll((a) => ({ ...a, dms: true }))}
              onMarkAll={groups.length ? undefined : markRead}
            />
          ) : null}
          {roomsOn && !shown.length ? <TogetherNone onStart={start} /> : null}
        </>
      )}
      <Sheet open={sheet} onClose={() => setSheet(false)} title="Find or start a group">
        <OptionList
          items={[
            {
              key: 'find',
              title: 'Find a group',
              sub: 'Book clubs, author groups and read-alongs',
              onPress: fromSheet(openDiscover),
            },
            {
              key: 'start',
              title: 'Start a reading room',
              sub: 'Read one book with friends',
              onPress: fromSheet(start),
            },
            {
              key: 'code',
              title: 'Join with a code',
              sub: 'A friend sent you a code',
              onPress: fromSheet(code),
            },
            {
              key: 'rooms',
              title: 'My reading rooms',
              sub: 'Everything you are reading with others, and finished rooms',
              onPress: fromSheet(() => router.push('/rooms')),
            },
          ]}
        />
      </Sheet>
    </Screen>
  );
}
