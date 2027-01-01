import { usePathname } from 'expo-router';
import { View } from 'react-native';
import Animated, { FadeIn, FadeOut } from 'react-native-reanimated';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { NET_TEXT } from '@arpedia/core';
import { Text, useTheme } from '@arpedia/ui';
import { useNetNotice } from '@/lib/network';

// Routes that never show the banner: kit and parity galleries, and the reader, which has its own
// messages (flow 04, books on the phone keep opening).
const NO_BANNER = /^\/(kit|parity|gate-preview|read)(\/|$)/;
// Credits draws its own offline state (flow 09, "You're offline. Updated…").
const OWN_OFFLINE = /^\/credits(\/|$)/;

/**
 * The banner over every screen (tabs and stack), mounted once in the root layout: no connection,
 * connected with no working internet, or slow internet (`.banner.warn` look).
 */
export function RootOfflineBanner() {
  const pathname = usePathname();
  const notice = useNetNotice();
  const { c, s } = useTheme();
  const insets = useSafeAreaInsets();
  if (NO_BANNER.test(pathname)) return null;
  const show = notice === 'offline' && OWN_OFFLINE.test(pathname) ? null : notice;
  return (
    <View pointerEvents="none" style={{ position: 'absolute', left: 0, right: 0, top: 0 }}>
      {show && (
        <Animated.View
          entering={FadeIn}
          exiting={FadeOut}
          accessibilityLiveRegion="polite"
          style={{
            backgroundColor: c.warnT,
            paddingTop: insets.top + s(8),
            paddingBottom: s(8),
            paddingHorizontal: s(16),
          }}
        >
          <Text size={13} color={c.warnInk} oneLine>
            {NET_TEXT[show]}
          </Text>
        </Animated.View>
      )}
    </View>
  );
}
