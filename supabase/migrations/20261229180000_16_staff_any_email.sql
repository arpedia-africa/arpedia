-- Staff invites to any work email (owner request, 29 Dec 2026).
--
-- Invites used to go only to @arpedia.africa addresses. A Super admin can now invite any valid email.
-- Everything else about an invite stays: only a Super admin sends one, the link works once and expires
-- in 72 hours, the account that accepts must have the invited email, two-step is still required, and
-- the invite is written to the audit log.
--
-- `invite_first_super_admin` (the set-up command) keeps the @arpedia.africa rule.
--
-- A personal address is more likely to have an Arpedia account already, perhaps one opened by somebody
-- else before the owner of the address. So joining the team now also clears that account's two-step
-- factors and signs it out everywhere, in the same transaction that gives the role. The Worker sets the
-- invited person's own password first.
--
-- The functions are their current definitions with only the lines about these changes altered.

create function public._valid_staff_email(p_email text) returns boolean
language sql immutable set search_path = '' as $$
  select coalesce(char_length(p_email) <= 254
    and p_email ~ '^[a-z0-9._%+''-]+@([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$', false)
$$;
revoke all on function public._valid_staff_email(text) from public, anon, authenticated;

alter table public.staff_invites drop constraint staff_invites_email_check;
alter table public.staff_invites add constraint staff_invites_email_check
  check (email = lower(email) and email ~ '^[^@\s]+@[^@\s]+\.[^@\s]+$');

create or replace function public.invite_staff(p_email text, p_name text, p_role public.staff_role, p_token_hash text,
  p_actor uuid default null)
returns uuid
language plpgsql security definer set search_path = '' as $$
declare
  v_actor uuid := coalesce(auth.uid(), p_actor);
  v_email text := lower(trim(p_email));
  v_id uuid;
begin
  if auth.uid() is not null then
    perform public.require_permission('manage_team');
  elsif coalesce(auth.role(), '') <> 'service_role' or p_actor is null
        or not exists (select 1 from public.staff_roles where user_id = p_actor and role = 'super_admin' and active) then
    raise exception 'Not allowed' using errcode = 'insufficient_privilege';
  end if;
  if not public._valid_staff_email(v_email) then
    raise exception 'Enter a valid email address' using errcode = 'check_violation';
  end if;
  if exists (select 1 from public.staff_roles s join auth.users u on u.id = s.user_id
             where lower(u.email) = v_email) then
    raise exception 'This person is already on the team' using errcode = 'unique_violation';
  end if;
  -- A new invite to the same email replaces the open one (Resend).
  update public.staff_invites set revoked_at = now()
    where email = v_email and accepted_at is null and revoked_at is null;
  insert into public.staff_invites (email, full_name, role, invited_by, token_hash)
    values (v_email, trim(p_name), p_role, v_actor, p_token_hash)
    returning id into v_id;
  perform public._audit_as(v_actor, 'team', 'staff.invite', 'staff_invite', v_id::text, trim(p_name),
    'Invited ' || v_email, null, jsonb_build_object('email', v_email, 'role', p_role), null);
  return v_id;
end $$;

create or replace function public.accept_staff_invite(p_token_hash text, p_user uuid) returns public.staff_role
language plpgsql security definer set search_path = '' as $$
declare
  i public.staff_invites;
begin
  if coalesce(auth.role(), '') <> 'service_role' then
    raise exception 'Not allowed' using errcode = 'insufficient_privilege';
  end if;
  select * into i from public.staff_invites where token_hash = p_token_hash for update;
  if not found or i.accepted_at is not null or i.revoked_at is not null or i.expires_at <= now() then
    raise exception 'This invite link has expired or was already used' using errcode = 'no_data_found';
  end if;
  if (select lower(email) from auth.users where id = p_user) <> i.email then
    raise exception 'Invite email does not match' using errcode = 'check_violation';
  end if;
  -- Nothing set up on this account before the invite may open the console.
  delete from auth.mfa_factors where user_id = p_user;
  delete from auth.sessions where user_id = p_user;
  update public.staff_invites set accepted_at = now(), accepted_user_id = p_user where id = i.id;
  update public.profiles set full_name = i.full_name where id = p_user and full_name = '';
  insert into public.staff_roles (user_id, role, created_by) values (p_user, i.role, i.invited_by)
    on conflict (user_id) do update set role = excluded.role, active = true, disabled_at = null,
      disabled_by = null, created_by = excluded.created_by;
  perform public._audit_as(p_user, 'team', 'staff.accept_invite', 'staff', p_user::text, i.full_name,
    i.full_name || ' accepted the invite', null, jsonb_build_object('role', i.role), null);
  return i.role;
end $$;
