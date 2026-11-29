-- Flow 14 rule 22 (spec check 14-20): a suspended reader who logs in is told "Your account is
-- suspended until 12 Dec. You can appeal from the email we sent." GoTrue refuses a banned_until user
-- with `user_banned` whatever the password, so the sign-in Worker can't say more from that alone
-- without telling anyone which emails are suspended. It asks this instead, after GoTrue refused:
--   {reason: 'deleted'}                     the account's deletion is under way (flow 10)
--   {reason: 'suspended', ends_at: <time>}  a live suspension (the latest end if several)
--   {reason: 'banned'}                      a live ban (no end)
--   null                                    wrong email or password, or nothing blocks sign-in
-- only when the password is right. A ban outranks a suspension (`active_sanction`). Erased
-- accounts have no email or password left, so they always get null. Service role only.
-- This is a new name beside `banned_sign_in_reason` (deleted only, on fix/app-batch-2), so both
-- can merge in any order; the Worker moves to this one.
create function public.sign_in_block(p_email text, p_password text) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  v_user uuid;
  v_deleted boolean;
  s record;
begin
  if p_email is null or p_password is null or p_password = '' then
    return null;
  end if;
  select u.id, p.deleted_at is not null into v_user, v_deleted
  from auth.users u
  join public.profiles p on p.id = u.id
  where lower(u.email) = lower(trim(p_email))
    and u.encrypted_password is not null
    and u.encrypted_password = extensions.crypt(p_password, u.encrypted_password)
  limit 1;
  if v_user is null then
    return null;
  end if;
  if v_deleted then
    return jsonb_build_object('reason', 'deleted');
  end if;

  -- `active_sanction` puts a ban first, then the suspension that ends last (the same end GoTrue's
  -- banned_until gets from `_sync_auth_ban`). A suspension with no end reads as banned.
  select * into s from public.active_sanction(v_user);
  if s.kind = 'ban' or (s.kind = 'suspend' and s.ends_at is null) then
    return jsonb_build_object('reason', 'banned');
  elsif s.kind = 'suspend' then
    return jsonb_build_object('reason', 'suspended', 'ends_at', s.ends_at);
  end if;
  return null;
end $$;

revoke all on function public.sign_in_block(text, text) from public, anon, authenticated;
grant execute on function public.sign_in_block(text, text) to service_role;
