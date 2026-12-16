import { describe, expect, it } from 'vitest';
import type { Env } from '../env';
import { mailFrom } from './mail-from';

const env = (d?: string) => ({ EMAIL_SEND_DOMAIN: d }) as Env;

describe('mailFrom', () => {
  it('leaves the sender alone without a send domain', () => {
    expect(mailFrom(env(), 'Arpedia <hello@arpedia.africa>')).toEqual({
      from: 'Arpedia <hello@arpedia.africa>',
    });
  });
  it('sends from the send domain and replies to the real address', () => {
    expect(mailFrom(env('mail.arpedia.africa'), 'Arpedia Support <support@arpedia.africa>')).toEqual({
      from: 'Arpedia Support <support@mail.arpedia.africa>',
      reply_to: 'support@arpedia.africa',
    });
  });
  it('keeps a reply-to that is already set', () => {
    expect(
      mailFrom(env('mail.arpedia.africa'), 'Arpedia <hello@arpedia.africa>', 'help@arpedia.africa').reply_to,
    ).toBe('help@arpedia.africa');
  });
});
