import { useEffect, useState } from 'react';
import { View } from 'react-native';
import { Btn, Cell, Field, Group, Link, Press, Sheet, Text, useTheme } from '@arpedia/ui';
import type { ChapterEdit, OutlineChapter } from '@arpedia/core';

/** What the sheet over the chapter list shows, and for which chapter (`key` survives moves). */
export type ChapterPanel =
  | { mode: 'rename' | 'more' | 'split'; key: string }
  /** Naming the chapter that starts at paragraph `at`. */
  | { mode: 'name'; key: string; at: number };

/** Paragraphs drawn at once: a long chapter opens fast, and Show more brings the rest. */
const PARAS = 60;

/**
 * The one sheet of s-studio-chapters: rename, everything else a chapter can do (move, join, split,
 * remove), and picking where a new chapter starts. One sheet that changes its content, because iOS
 * can't open a second one while the first is closing.
 */
export function ChapterSheet({
  chapters,
  panel,
  onPanel,
  onEdit,
}: {
  chapters: OutlineChapter[];
  panel: ChapterPanel | null;
  onPanel: (p: ChapterPanel | null) => void;
  onEdit: (e: ChapterEdit, done: string) => void;
}) {
  const { c, s, bw } = useTheme();
  const [title, setTitle] = useState('');
  const [shown, setShown] = useState(PARAS);
  // The last panel stays drawn while the sheet slides away.
  const [last, setLast] = useState(panel);
  if (panel && panel !== last) setLast(panel);
  const at = last ? chapters.findIndex((x) => x.key === last.key) : -1;
  const ch = chapters[at];
  const mode = last?.mode;
  const splitAt = last?.mode === 'name' ? last.at : 0;

  useEffect(() => {
    if (!panel || !ch) return;
    if (panel.mode === 'rename') setTitle(ch.title);
    if (panel.mode === 'split') setShown(PARAS);
    if (panel.mode === 'name') {
      // A short line is usually the new chapter's own heading.
      const line = ch.paras[panel.at]?.text ?? '';
      setTitle(line.length <= 80 ? line : '');
    }
    // Only when the sheet opens or changes what it shows.
  }, [panel]);

  const close = () => onPanel(null);
  const name = (i: number) => chapters[i]?.title || 'Untitled chapter';
  const done = (e: ChapterEdit, message: string) => {
    onEdit(e, message);
    close();
  };
  // Removing the last chapter that isn't an opening page would leave no book.
  const removable = chapters.some((x, i) => i !== at && !x.front);

  let body = null;
  if (ch && (mode === 'rename' || mode === 'name')) {
    const t = title.trim();
    body = (
      <View style={{ gap: s(16) }}>
        <Field
          label="Title"
          value={title}
          onChangeText={setTitle}
          maxLength={200}
          autoCapitalize="words"
          autoFocus
        />
        <Btn
          label={mode === 'rename' ? 'Save' : 'Start the chapter here'}
          block
          disabled={!t}
          onPress={() =>
            mode === 'rename'
              ? done({ op: 'rename', ord: at, title: t }, `Renamed to ${t}`)
              : done({ op: 'split', ord: at, at: splitAt, title: t }, `${t} is now its own chapter`)
          }
        />
      </View>
    );
  } else if (ch && mode === 'more') {
    body = (
      <Group>
        {at > 0 ? (
          <Cell
            title="Move up"
            sub={`Before ${name(at - 1)}`}
            ugc
            onPress={() => onEdit({ op: 'move', ord: at, to: at - 1 }, `${name(at)} moved up`)}
          />
        ) : null}
        {at < chapters.length - 1 ? (
          <Cell
            title="Move down"
            sub={`After ${name(at + 1)}`}
            ugc
            onPress={() => onEdit({ op: 'move', ord: at, to: at + 1 }, `${name(at)} moved down`)}
          />
        ) : null}
        {at > 0 ? (
          <Cell
            title="Join to the chapter above"
            sub={`Becomes part of ${name(at - 1)}`}
            ugc
            onPress={() => done({ op: 'merge_up', ord: at }, `Joined to ${name(at - 1)}`)}
          />
        ) : null}
        {ch.paras.length > 1 ? (
          <Cell
            title="Split into two chapters"
            sub="Pick where the new one starts"
            onPress={() => onPanel({ mode: 'split', key: ch.key })}
          />
        ) : null}
        {removable ? (
          <Cell
            title="Remove from the book"
            sub="Its text leaves the book too"
            danger
            onPress={() => done({ op: 'remove', ord: at }, `${name(at)} removed`)}
          />
        ) : null}
      </Group>
    );
  } else if (ch && mode === 'split') {
    body = (
      <View>
        <Text size={13.5} color="ink2" style={{ lineHeight: s(13.5) * 1.45, paddingBottom: s(8) }}>
          Tap the first line of the new chapter.
        </Text>
        {ch.paras.slice(1, shown).map((p, i) => (
          <Press
            key={i}
            onPress={() => onPanel({ mode: 'name', key: ch.key, at: i + 1 })}
            accessibilityRole="button"
            accessibilityLabel={`Start a new chapter at: ${p.text.slice(0, 80)}`}
            style={{
              minHeight: s(44),
              justifyContent: 'center',
              paddingVertical: s(10),
              borderTopWidth: bw(1),
              borderTopColor: c.line,
            }}
          >
            <Text
              family="reading"
              size={14}
              numberOfLines={3}
              ellipsizeMode="tail"
              style={{ lineHeight: s(14) * 1.5 }}
            >
              {p.text}
            </Text>
          </Press>
        ))}
        {shown < ch.paras.length ? (
          <View style={{ alignItems: 'center', paddingTop: s(12) }}>
            <Link label="Show more" onPress={() => setShown((n) => n + PARAS)} />
          </View>
        ) : null}
      </View>
    );
  }

  return (
    <Sheet
      open={!!panel && !!ch}
      onClose={close}
      title={
        mode === 'rename'
          ? 'Chapter title'
          : mode === 'split'
            ? 'Where does it start?'
            : mode === 'name'
              ? 'Name the new chapter'
              : name(at)
      }
      sub={mode === 'more' ? `${at + 1} of ${chapters.length} in the book` : undefined}
    >
      {body}
    </Sheet>
  );
}
