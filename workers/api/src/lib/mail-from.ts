// Resend can only send from a domain the API key covers. Senders are stored as @arpedia.africa
// (a database rule); when EMAIL_SEND_DOMAIN is set (for example mail.arpedia.africa) the address is
// sent from that domain instead and replies go to the real @arpedia.africa address.
import type { Env } from '../env';

export function mailFrom(env: Env, from: string, replyTo?: string): { from: string; reply_to?: string } {
  const domain = env.EMAIL_SEND_DOMAIN?.trim();
  const m = from.match(/<([^@\s<>]+)@arpedia\.africa>/);
  if (!domain || !m) return replyTo ? { from, reply_to: replyTo } : { from };
  const real = `${m[1]}@arpedia.africa`;
  return { from: from.replace(`${real}>`, `${m[1]}@${domain}>`), reply_to: replyTo ?? real };
}
