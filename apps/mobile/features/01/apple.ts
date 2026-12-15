import { Platform } from 'react-native';
import * as AppleAuthentication from 'expo-apple-authentication';
import * as Crypto from 'expo-crypto';
import { supabase } from '@/lib/supabase';

// Sign in with Apple, iPhone only (App Review guideline 4.8: an app that offers Google sign-in must
// offer Apple too). Apple's sheet returns an identity token; Supabase signInWithIdToken checks it
// against the raw nonce (Apple sees only its SHA-256). Needs the Apple provider on in Supabase with
// `africa.arpedia.reader` as a client id. Apple gives the name only on the first sign-in, so it is
// saved to the profile metadata then.
export const appleAvailable = Platform.OS === 'ios';

/** Returns true when signed in, false when the reader closed Apple's sheet. Throws on failure. */
export async function signInWithApple(): Promise<boolean> {
  if (!appleAvailable || !(await AppleAuthentication.isAvailableAsync()))
    throw new Error('apple_unavailable');
  const rawNonce = Crypto.randomUUID();
  const hashed = await Crypto.digestStringAsync(Crypto.CryptoDigestAlgorithm.SHA256, rawNonce);
  let cred: AppleAuthentication.AppleAuthenticationCredential;
  try {
    cred = await AppleAuthentication.signInAsync({
      requestedScopes: [
        AppleAuthentication.AppleAuthenticationScope.FULL_NAME,
        AppleAuthentication.AppleAuthenticationScope.EMAIL,
      ],
      nonce: hashed,
    });
  } catch (e) {
    if ((e as { code?: string }).code === 'ERR_REQUEST_CANCELED') return false;
    throw e;
  }
  if (!cred.identityToken) throw new Error('apple_no_id_token');
  const { error } = await supabase.auth.signInWithIdToken({
    provider: 'apple',
    token: cred.identityToken,
    nonce: rawNonce,
  });
  if (error) throw error;
  const name = [cred.fullName?.givenName, cred.fullName?.familyName].filter(Boolean).join(' ');
  if (name) await supabase.auth.updateUser({ data: { full_name: name, name } }).catch(() => {});
  return true;
}
