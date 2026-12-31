import type { ReactNode } from 'react';
import { View } from 'react-native';
import {
  Avatar,
  Btn,
  Count,
  Cover,
  EmptyState,
  OnHero,
  Petals,
  Press,
  Section,
  Skeleton,
  Text,
  motion,
  rgba,
  useTheme,
  type AvatarTone,
  type CoverTone,
} from '@arpedia/ui';

// Flow 06 Community pieces that mirror prototype elements one to one
// (`node tools/screen.mjs s-community s-community-new s-community-start --css`).

/** `.hero.hero--title`: the title on the band, nothing else. */
export function CommunityHero() {
  const { c, s } = useTheme();
  return (
    <OnHero.Provider value>
      <View style={{ backgroundColor: c.org, overflow: 'hidden', paddingBottom: s(12) }}>
        <Petals size={s(260)} style={{ right: s(-110), top: s(-90) }} />
        <View style={{ justifyContent: 'center', minHeight: s(52), paddingHorizontal: s(16) }}>
          <Text
            variant="display"
            size={30}
            color="onOrg"
            oneLine
            accessibilityRole="header"
            style={{ lineHeight: s(30) * 1.02 }}
          >
            Community
          </Text>
        </View>
      </View>
    </OnHero.Provider>
  );
}

/** `.badge-auth`: 10px/700 on night, radius 5, padding 1 5. */
export function AuthorBadge() {
  const { c, s } = useTheme();
  return (
    <View
      style={{
        backgroundColor: c.night,
        borderRadius: s(5),
        paddingVertical: s(1),
        paddingHorizontal: s(5),
      }}
    >
      <Text size={10} weight={700} color={c.nightOn} oneLine style={{ lineHeight: s(10) * 1.45 }}>
        Author
      </Text>
    </View>
  );
}

export interface InboxRowView {
  id: string;
  name: string;
  tone: AvatarTone;
  avatarUrl?: string | null;
  /** One-to-one message: round avatar; groups are square (`.av.sq`). */
  person: boolean;
  author: boolean;
  sub: string;
  unread: number;
  muted: boolean;
}

/** `.cell.cell--tap` in a flush group: avatar, name (Author badge), one-line sub, unread count. */
export function InboxRowCell({
  row,
  divider,
  onPress,
}: {
  row: InboxRowView;
  divider: boolean;
  onPress: () => void;
}) {
  const { c, s, bw } = useTheme();
  return (
    <Press
      onPress={onPress}
      pressScale={motion.press.row}
      accessibilityLabel={`${row.name}, ${row.sub}${row.unread ? `, ${row.unread} unread` : ''}`}
      style={{
        flexDirection: 'row',
        alignItems: 'center',
        gap: s(12),
        paddingVertical: s(12),
        paddingHorizontal: s(16),
        minHeight: s(56),
        ...(divider ? { borderTopWidth: bw(1), borderTopColor: c.line } : null),
      }}
    >
      <Avatar name={row.name} uri={row.avatarUrl ?? undefined} tone={row.tone} square={!row.person} />
      <View style={{ flex: 1, minWidth: 0, gap: s(2) }}>
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: s(6), minWidth: 0 }}>
          <Text size={14.5} weight={600} ellipsis style={{ flexShrink: 1, lineHeight: s(14.5) * 1.3 }}>
            {row.name}
          </Text>
          {row.author ? <AuthorBadge /> : null}
        </View>
        <Text size={12.5} color="ink3" ellipsis style={{ lineHeight: s(12.5) * 1.35 }}>
          {row.sub}
        </Text>
      </View>
      {row.unread > 0 ? (
        row.muted ? (
          // Muted groups: a quiet dot, not a number (rule 5)
          <View style={{ width: s(9), height: s(9), borderRadius: 999, backgroundColor: c.line }} />
        ) : (
          <Count value={row.unread} />
        )
      ) : null}
    </Press>
  );
}

/** `.section` with `.group.group--flush`: Your groups or Private messages. */
export function InboxSection({
  title,
  rows,
  total,
  onOpen,
  onShowAll,
  onMarkAll,
}: {
  title: string;
  rows: InboxRowView[];
  /** All the rows there are; more than `rows` adds "Show all N". */
  total: number;
  onOpen: (row: InboxRowView) => void;
  onShowAll: () => void;
  /** Present while something is unread. */
  onMarkAll?: () => void;
}) {
  const { c, s, bw } = useTheme();
  return (
    <Section title={title} link={onMarkAll ? 'Mark all read' : undefined} onLink={onMarkAll}>
      {rows.map((r, i) => (
        <InboxRowCell key={r.id} row={r} divider={i > 0} onPress={() => onOpen(r)} />
      ))}
      {total > rows.length ? (
        <Press
          onPress={onShowAll}
          pressScale={motion.press.row}
          accessibilityRole="button"
          style={{
            minHeight: s(48),
            justifyContent: 'center',
            paddingHorizontal: s(16),
            borderTopWidth: bw(1),
            borderTopColor: c.line,
          }}
        >
          <Text size={13.5} weight={600} color="orgInk" oneLine>
            {`Show all ${total}`}
          </Text>
        </Press>
      ) : null}
    </Section>
  );
}

/** `.com-pace`: my progress as the bar, everyone else as a dot. */
function Pace({ mine, others, track }: { mine: number; others: number[]; track?: string }) {
  const { c, s } = useTheme();
  // A dot at 0% or 100% stays inside the bar's ends.
  const at = (p: number) => `${Math.max(2, Math.min(98, p))}%` as const;
  return (
    <View
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      style={{
        height: s(6),
        borderRadius: s(6),
        backgroundColor: track ?? c.surface,
        marginTop: s(12),
        marginBottom: s(7),
      }}
    >
      <View
        style={{
          width: `${Math.max(0, Math.min(100, mine))}%`,
          height: '100%',
          borderRadius: s(6),
          backgroundColor: c.acc,
        }}
      />
      {others.map((p, i) => (
        <View
          key={i}
          style={{
            position: 'absolute',
            left: at(p),
            top: s(3) - s(6),
            width: s(12),
            height: s(12),
            marginLeft: -s(6),
            borderRadius: 999,
            borderWidth: s(3),
            borderColor: c.ink3,
            backgroundColor: c.white,
          }}
        />
      ))}
    </View>
  );
}

export interface TogetherRowView {
  id: string;
  name: string;
  book: string;
  tone: CoverTone;
  coverUrl?: string;
  mine: number;
  others: number[];
  /** "You are at 34%. 2 friends are ahead of you." */
  line: string;
  unread: number;
  muted: boolean;
}

/** `.com-room`: cover, room name (unread count), book, everyone's place and one line about it. */
function TogetherRow({
  row,
  divider,
  onPress,
}: {
  row: TogetherRowView;
  divider: boolean;
  onPress: () => void;
}) {
  const { c, s, bw } = useTheme();
  return (
    <Press
      onPress={onPress}
      pressScale={motion.press.row}
      accessibilityRole="button"
      accessibilityLabel={`${row.name}, ${row.book}. ${row.line}${row.unread ? ` ${row.unread} unread` : ''}`}
      style={{
        flexDirection: 'row',
        alignItems: 'center',
        gap: s(14),
        paddingTop: s(divider ? 14 : 2),
        paddingBottom: s(14),
        ...(divider ? { borderTopWidth: bw(1), borderTopColor: c.line } : null),
      }}
    >
      <View style={{ width: s(58) }}>
        <Cover title={row.book} tone={row.tone} uri={row.coverUrl} size={48} fluid />
      </View>
      <View style={{ flex: 1, minWidth: 0 }}>
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: s(6) }}>
          <Text size={15.5} weight={700} ellipsis style={{ flexShrink: 1, lineHeight: s(15.5) * 1.25 }}>
            {row.name}
          </Text>
          {row.unread > 0 && !row.muted ? <Count value={row.unread} /> : null}
        </View>
        <Text size={13} color="ink2" ellipsis style={{ marginTop: s(2), lineHeight: s(13) * 1.4 }}>
          {row.book}
        </Text>
        <Pace mine={row.mine} others={row.others} />
        <Text size={13} color="ink2" numberOfLines={2} style={{ marginTop: s(2), lineHeight: s(13) * 1.4 }}>
          {row.line}
        </Text>
      </View>
    </Press>
  );
}

/** `.section` of `.com-room` rows. */
export function ReadingTogether({
  rows,
  onOpen,
  onSeeAll,
}: {
  rows: TogetherRowView[];
  onOpen: (id: string) => void;
  /** Present when there are more rooms than shown, or finished ones. */
  onSeeAll?: () => void;
}) {
  const { s } = useTheme();
  return (
    <Section title="Reading together" link={onSeeAll ? 'See all' : undefined} onLink={onSeeAll}>
      <View style={{ paddingHorizontal: s(16) }}>
        {rows.map((r, i) => (
          <TogetherRow key={r.id} row={r} divider={i > 0} onPress={() => onOpen(r.id)} />
        ))}
      </View>
    </Section>
  );
}

/** Reading together for someone with groups but no room yet: one line and one button. */
export function TogetherNone({ onStart }: { onStart: () => void }) {
  const { s } = useTheme();
  return (
    <Section title="Reading together">
      <View style={{ paddingHorizontal: s(16), gap: s(10), alignItems: 'flex-start' }}>
        <Text size={14} color="ink2" style={{ lineHeight: s(14) * 1.45 }}>
          Pick a book, invite a friend, and see how far each of you has read.
        </Text>
        <Btn label="Start a reading room" variant="s" size="sm" onPress={onStart} />
      </View>
    </Section>
  );
}

/** New reader (`s-community-new`): what reading together looks like, and two ways to start. */
export function NewReaderIntro({
  book,
  onStart,
  onCode,
}: {
  /** A real book for the sample; the sample is left out until there is one. */
  book?: { title: string; tone: CoverTone; uri?: string };
  onStart: () => void;
  onCode: () => void;
}) {
  const { c, s } = useTheme();
  return (
    <View>
      {/* .com-hi */}
      <View style={{ paddingTop: s(22), paddingHorizontal: s(16), gap: s(8) }}>
        <Text
          family="display"
          weight={800}
          size={22}
          accessibilityRole="header"
          style={{ lineHeight: s(22) * 1.12, letterSpacing: -s(22) * 0.015 }}
        >
          Read a book with someone
        </Text>
        <Text size={14.5} color="ink2" style={{ lineHeight: s(14.5) * 1.45 }}>
          Pick a book, invite a friend, and see how far each of you has read.
        </Text>
      </View>
      {/* .com-try */}
      {book ? (
        <View
          accessible
          accessibilityLabel={`Example: you and two friends reading ${book.title}`}
          style={{
            marginTop: s(14),
            marginHorizontal: s(16),
            borderRadius: s(16),
            padding: s(16),
            flexDirection: 'row',
            alignItems: 'center',
            gap: s(14),
            backgroundColor: c.orgTint2,
          }}
        >
          <Cover title={book.title} tone={book.tone} uri={book.uri} size={64} />
          <View style={{ flex: 1, minWidth: 0 }}>
            <Text size={14.5} weight={600} ellipsis style={{ lineHeight: s(14.5) * 1.3 }}>
              {book.title}
            </Text>
            <Pace mine={34} others={[22, 58]} track={rgba(c.orgRgb, 0.16)} />
            <Text size={13} color="ink2" oneLine>
              You and two friends
            </Text>
          </View>
        </View>
      ) : null}
      {/* .com-start */}
      <View style={{ marginTop: s(16), paddingHorizontal: s(16), gap: s(8) }}>
        <Btn label="Start a reading room" block onPress={onStart} />
        <Btn label="Join with a code" variant="g" block onPress={onCode} />
      </View>
    </View>
  );
}

export interface JoinRowView {
  id: string;
  name: string;
  tone: AvatarTone;
  avatarUrl?: string | null;
  /** "860 members" */
  sub: string;
}

/** "Groups to join": public groups with a Join button each; See all opens Discover. */
export function GroupsToJoin({
  rows,
  joining,
  onOpen,
  onJoin,
  onSeeAll,
}: {
  rows: JoinRowView[];
  /** The group being joined. */
  joining?: string;
  onOpen: (id: string) => void;
  onJoin: (id: string) => void;
  onSeeAll: () => void;
}) {
  const { c, s, bw } = useTheme();
  return (
    <Section title="Groups to join" link="See all" onLink={onSeeAll}>
      {rows.map((r, i) => (
        <Press
          key={r.id}
          onPress={() => onOpen(r.id)}
          pressScale={motion.press.row}
          accessibilityLabel={`${r.name}, ${r.sub}`}
          style={{
            flexDirection: 'row',
            alignItems: 'center',
            gap: s(12),
            paddingVertical: s(12),
            paddingHorizontal: s(16),
            minHeight: s(56),
            ...(i ? { borderTopWidth: bw(1), borderTopColor: c.line } : null),
          }}
        >
          <Avatar name={r.name} uri={r.avatarUrl ?? undefined} tone={r.tone} square />
          <View style={{ flex: 1, minWidth: 0, gap: s(2) }}>
            <Text size={14.5} weight={600} ellipsis style={{ lineHeight: s(14.5) * 1.3 }}>
              {r.name}
            </Text>
            <Text size={12.5} color="ink3" ellipsis style={{ lineHeight: s(12.5) * 1.35 }}>
              {r.sub}
            </Text>
          </View>
          <Btn label="Join" variant="s" size="sm" loading={joining === r.id} onPress={() => onJoin(r.id)} />
        </Press>
      ))}
    </Section>
  );
}

/** `.com-foot`: the one button that finds and starts everything. */
export function CommunityFoot({ children }: { children: ReactNode }) {
  const { c, s, bw } = useTheme();
  return (
    <View
      style={{
        paddingVertical: s(12),
        paddingHorizontal: s(16),
        backgroundColor: c.white,
        borderTopWidth: bw(1),
        borderTopColor: c.line,
      }}
    >
      {children}
    </View>
  );
}

/** Loading: one section of room rows, then one of group rows. */
export function CommunitySkeleton() {
  const { c, s, bw } = useTheme();
  const head = (
    <View style={{ paddingTop: s(28), paddingHorizontal: s(16), paddingBottom: s(16) }}>
      <Skeleton width={s(150)} height={s(18)} />
    </View>
  );
  return (
    <View>
      {head}
      {[0, 1].map((i) => (
        <View
          key={i}
          style={{ flexDirection: 'row', alignItems: 'center', gap: s(14), padding: s(16), paddingTop: 0 }}
        >
          <Skeleton width={s(58)} height={s(87)} radius={6} />
          <View style={{ flex: 1, gap: s(9) }}>
            <Skeleton width="60%" height={14} />
            <Skeleton width="45%" height={11} />
            <Skeleton width="100%" height={6} />
            <Skeleton width="75%" height={11} />
          </View>
        </View>
      ))}
      {head}
      {[0, 1, 2].map((i) => (
        <View
          key={i}
          style={{
            flexDirection: 'row',
            alignItems: 'center',
            gap: s(12),
            paddingVertical: s(12),
            paddingHorizontal: s(16),
            minHeight: s(56),
            ...(i ? { borderTopWidth: bw(1), borderTopColor: c.line } : null),
          }}
        >
          <Skeleton width={s(36)} height={36} radius={14} />
          <View style={{ flex: 1, gap: s(6) }}>
            <Skeleton width="55%" height={13} />
            <Skeleton width="85%" height={11} />
          </View>
        </View>
      ))}
    </View>
  );
}

export function InboxError({ onRetry }: { onRetry: () => void }) {
  return (
    <EmptyState
      title="Couldn't load your conversations"
      body="Check your connection and try again."
      action={{ label: 'Try again', onPress: onRetry }}
    />
  );
}
