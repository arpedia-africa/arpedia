import { useState } from 'react';
import { View } from 'react-native';
import { Btn, Press, Sheet, Text, useTheme } from '@arpedia/ui';
import { ComPin } from './ChatViews';
import type { PinnedMessage } from './chat';

const HIDDEN = 'A message you blocked or reported';

/**
 * What a group's owner or moderators pinned (flow 06 rule 24): the newest in the bar under the
 * header. A tap goes to the message; when there are several, or it is older than the messages on
 * screen, a sheet shows them in full.
 */
export function PinnedBar({
  pins,
  onJump,
  onUnpin,
  offline,
}: {
  pins: PinnedMessage[] | undefined;
  /** Scrolls to the message. False when it isn't loaded. */
  onJump: (id: string) => boolean;
  /** Owner and moderators only. */
  onUnpin?: (id: string) => void;
  offline?: boolean;
}) {
  const { c, s, bw } = useTheme();
  const [open, setOpen] = useState(false);
  const first = pins?.[0];
  if (!first) return null;
  const many = pins.length > 1;
  return (
    <>
      <ComPin
        title={(first.body ?? HIDDEN).replace(/\s+/g, ' ')}
        note={many ? `${pins.length} pinned messages` : `Pinned · ${first.sender_name}`}
        onPress={() => {
          if (many || !onJump(first.id)) setOpen(true);
        }}
      />
      <Sheet open={open} onClose={() => setOpen(false)} title={many ? 'Pinned messages' : 'Pinned message'}>
        <View>
          {pins.map((p, i) => (
            <View
              key={p.id}
              style={{
                flexDirection: 'row',
                alignItems: 'flex-start',
                gap: s(12),
                paddingVertical: s(12),
                ...(i ? { borderTopWidth: bw(1), borderTopColor: c.line } : null),
              }}
            >
              <Press
                onPress={() => {
                  if (onJump(p.id)) setOpen(false);
                }}
                pressScale={1}
                accessibilityRole="button"
                accessibilityLabel={`${p.sender_name}: ${p.body ?? HIDDEN}`}
                style={{ flex: 1, minWidth: 0, minHeight: s(44), gap: s(2) }}
              >
                <Text size={13} weight={700} color="ink2" ellipsis>
                  {p.sender_name}
                </Text>
                <Text size={15} style={{ lineHeight: s(15) * 1.45 }}>
                  {p.body ?? HIDDEN}
                </Text>
              </Press>
              {onUnpin ? (
                <Btn
                  label="Unpin"
                  variant="g"
                  size="sm"
                  disabled={offline}
                  onPress={() => {
                    onUnpin(p.id);
                    if (!many) setOpen(false);
                  }}
                />
              ) : null}
            </View>
          ))}
        </View>
      </Sheet>
    </>
  );
}
