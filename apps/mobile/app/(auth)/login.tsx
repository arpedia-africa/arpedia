import { useEffect, useRef, useState } from 'react';
import { router, useLocalSearchParams } from 'expo-router';
import { Screen, useToast } from '@arpedia/ui';
import { validEmail } from '@arpedia/core';
import { supabase } from '@/lib/supabase';
import { ForgotSheet, LoginView, type FieldErrors, type LoginValues } from '../../features/01/AuthViews';
import { useTrack } from '../../features/01/analytics';
import { appleAvailable, signInWithApple } from '../../features/01/apple';
import { googleConfigured, signInWithGoogle } from '../../features/01/google';
import { signInWithPassword } from '../../features/01/passwordSignIn';
import {
  COPY,
  afterSignIn,
  AccountBlocked,
  blockedCopy,
  isAccountDeleted,
  isNetworkError,
  isRateLimited,
  offlineNow,
} from '../../features/01/session';

export default function Login() {
  const track = useTrack();
  const toast = useToast();
  // Rule 36: after deleting the account the reader lands here with a goodbye.
  // A project that requires email confirmation sends sign-up here with confirm=1 (rule 5).
  const { deleted, confirm } = useLocalSearchParams<{ deleted?: string; confirm?: string }>();
  useEffect(() => {
    if (deleted === '1')
      toast({
        message: 'Your account is deleted. Thank you for reading with Arpedia. Goodbye.',
        duration: 6000,
      });
    else if (confirm === '1')
      toast({ message: 'Account created. Confirm the link we emailed you, then log in.', duration: 6000 });
  }, [deleted, confirm, toast]);
  const [values, setValues] = useState<LoginValues>({ email: '', password: '' });
  const [errors, setErrors] = useState<FieldErrors<'email' | 'password' | 'form'>>({});
  const [busy, setBusy] = useState<'password' | 'google' | 'apple' | null>(null);
  const running = useRef(false);
  const [forgot, setForgot] = useState({ open: false, email: '', sent: false, busy: false, error: '' });

  const checkEmail = (email = values.email) =>
    validEmail(email) ? undefined : 'Enter a valid email address.';

  const submit = async () => {
    if (running.current) return;
    const emailErr = checkEmail();
    const pwErr = values.password ? undefined : 'Enter your password.';
    setErrors({ email: emailErr, password: pwErr });
    if (emailErr || pwErr) return;
    running.current = true;
    setBusy('password');
    try {
      if (await offlineNow()) {
        track('login_failed', { reason: 'network' });
        setErrors({ form: COPY.offline });
        return;
      }
      const { data, error } = await signInWithPassword(values.email.trim(), values.password);
      if (error) {
        const reason = isNetworkError(error) ? 'network' : isRateLimited(error) ? 'rate_limited' : 'wrong';
        track('login_failed', { reason });
        if (reason === 'network') setErrors({ form: COPY.offline });
        else setErrors({ password: reason === 'rate_limited' ? COPY.tooMany : COPY.wrongLogin });
        return;
      }
      track('login_succeeded', { method: 'email' });
      await afterSignIn(data.user.id);
    } catch (e) {
      setErrors({
        form:
          e instanceof AccountBlocked
            ? blockedCopy(e)
            : isAccountDeleted(e)
              ? COPY.deleted
              : isNetworkError(e)
                ? COPY.offline
                : COPY.generic,
      });
    } finally {
      running.current = false;
      setBusy(null);
    }
  };

  const google = async () => {
    if (running.current) return;
    running.current = true;
    setBusy('google');
    setErrors({});
    try {
      if (!(await signInWithGoogle())) return; // picker closed: back to the form, no message
      const { data } = await supabase.auth.getUser();
      track('login_succeeded', { method: 'google' });
      if (data.user) await afterSignIn(data.user.id);
    } catch (e) {
      if (isAccountDeleted(e)) return setErrors({ form: COPY.deleted });
      track('login_failed', { reason: 'google' });
      setErrors({ form: isNetworkError(e) ? COPY.offline : COPY.googleFailed });
    } finally {
      running.current = false;
      setBusy(null);
    }
  };

  const sendReset = async () => {
    if (!validEmail(forgot.email)) return setForgot((f) => ({ ...f, error: 'Enter a valid email address.' }));
    setForgot((f) => ({ ...f, busy: true, error: '' }));
    const { error } = await supabase.auth.resetPasswordForEmail(forgot.email.trim(), {
      redirectTo: 'arpedia://reset-password',
    });
    // Same reply for every email (rule 11); only a dead network is worth saying.
    setForgot((f) => ({
      ...f,
      busy: false,
      sent: !(error && isNetworkError(error)),
      error: error && isNetworkError(error) ? COPY.offline : '',
    }));
  };

  const apple = async () => {
    if (running.current) return;
    running.current = true;
    setBusy('apple');
    setErrors({});
    try {
      if (!(await signInWithApple())) return; // sheet closed: back to the form, no message
      const { data } = await supabase.auth.getUser();
      track('login_succeeded', { method: 'apple' });
      if (data.user) await afterSignIn(data.user.id);
    } catch (e) {
      if (isAccountDeleted(e)) return setErrors({ form: COPY.deleted });
      track('login_failed', { reason: 'apple' });
      setErrors({ form: isNetworkError(e) ? COPY.offline : COPY.appleFailed });
    } finally {
      running.current = false;
      setBusy(null);
    }
  };
  return (
    <Screen top="org" contentStyle={{ flexGrow: 1 }}>
      <LoginView
        values={values}
        errors={errors}
        busy={busy}
        onChange={(v) => {
          setValues((cur) => ({ ...cur, ...v }));
          setErrors((cur) => ({
            ...cur,
            ...(v.email !== undefined ? { email: undefined } : {}),
            password: undefined,
            form: undefined,
          }));
        }}
        onBlur={(f) => f === 'email' && values.email && setErrors((cur) => ({ ...cur, email: checkEmail() }))}
        onSubmit={submit}
        onGoogle={googleConfigured ? google : undefined}
        onApple={appleAvailable ? apple : undefined}
        onForgot={() => setForgot({ open: true, email: values.email, sent: false, busy: false, error: '' })}
        onCreate={() => router.replace('/(auth)/signup')}
      />
      <ForgotSheet
        open={forgot.open}
        onClose={() => setForgot((f) => ({ ...f, open: false }))}
        email={forgot.email}
        onEmail={(email) => setForgot((f) => ({ ...f, email, error: '' }))}
        error={forgot.error || undefined}
        sent={forgot.sent}
        busy={forgot.busy}
        onSend={sendReset}
      />
    </Screen>
  );
}
