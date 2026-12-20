import { Platform } from 'react-native';

// Store wording per platform. Copy is written for Google Play; on iPhone the same sentences name the
// App Store and Apple ID instead (App Review rejects apps that mention another platform's store).
export const isIos = Platform.OS === 'ios';

const IOS: [RegExp, string][] = [
  [/Subscribe with Google Play/g, 'Subscribe'],
  [/Billed by Google Play/g, 'Billed by Apple'],
  [/your Google Play account/g, 'your Apple ID settings'],
  [/Google Play subscriptions/g, 'App Store subscriptions'],
  [/This Google Play subscription/g, 'This App Store subscription'],
  [/This Google account/g, 'This Apple ID'],
  [/this Google account/g, 'this Apple ID'],
  [/^Google Play /, 'The App Store '],
  [/Google Play/g, 'the App Store'],
];

/** The sentence as written on Android; on iPhone, with the App Store's names. */
export const storeText = (text: string) =>
  isIos ? IOS.reduce((t, [from, to]) => t.replace(from, to), text) : text;

/** The store's subscriptions page (cancel, pause, payment method). */
export const SUBSCRIPTIONS_URL = isIos
  ? 'https://apps.apple.com/account/subscriptions'
  : 'https://play.google.com/store/account/subscriptions';
