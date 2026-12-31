import type { Metadata } from 'next';
import { redirect } from 'next/navigation';
import { AuthFrame } from '@/components/auth-frame';
import { NewPasswordForm } from './new-password-form';

// The address holds the one-time token, so it must not leak through the Referer header.
export const metadata: Metadata = { title: 'New password · Arpedia Admin', referrer: 'no-referrer' };

/**
 * The emailed reset link opens here. The token is only used up when the form is sent. The prototype
 * has no screen for this; it reuses the s-signin-reset card.
 */
export default async function NewPasswordPage({ searchParams }: { searchParams: Promise<{ token?: string }> }) {
  const { token } = await searchParams;
  if (typeof token !== 'string' || !token) redirect('/sign-in/reset?error=expired');
  return (
    <AuthFrame
      title="Back in, safely."
      lead="We'll send a link to your work email. It works once and expires in 30 minutes."
    >
      <NewPasswordForm token={token} />
    </AuthFrame>
  );
}
