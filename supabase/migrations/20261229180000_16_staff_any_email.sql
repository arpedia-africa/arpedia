-- Staff invites to any work email (owner request, 29 Dec 2026).
--
-- Invites used to go only to @arpedia.africa addresses. A Super admin can now invite any valid email.
-- Everything else about an invite stays: only a Super admin sends one, the link works once and expires
-- in 72 hours, the account that accepts must have the invited email, two-step is still required, and
-- the invite is written to the audit log.
--
-- The two functions are their current definitions with only the address check altered.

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

create or replace function public.invite_first_super_admin(p_email text, p_name text, p_token_hash text) returns uuid
language plpgsql security definer set search_path = '' as $$
declare
  v_email text := lower(trim(p_email));
  v_id uuid;
begin
  perform public._require_service('invite_first_super_admin');
  if exists (select 1 from public.staff_roles where role = 'super_admin' and active) then
    raise exception 'A Super admin already exists' using errcode = 'unique_violation';
  end if;
  if not public._valid_staff_email(v_email) then
    raise exception 'Enter a valid email address' using errcode = 'check_violation';
  end if;
  if coalesce(trim(p_name), '') = '' or p_token_hash !~ '^[0-9a-f]{64}$' then
    raise exception 'name and token' using errcode = 'invalid_parameter_value';
  end if;
  -- Running set-up again replaces the open invite (a fresh link), never adds a second one.
  update public.staff_invites set revoked_at = now()
  where role = 'super_admin' and accepted_at is null and revoked_at is null;
  insert into public.staff_invites (email, full_name, role, invited_by, token_hash)
  values (v_email, trim(p_name), 'super_admin', null, p_token_hash)
  returning id into v_id;
  perform public.write_audit('team', 'staff.invite_first_super_admin', 'staff_invite', v_id::text,
    trim(p_name), 'Invited the first Super admin ' || v_email, null,
    jsonb_build_object('email', v_email, 'role', 'super_admin'), null);
  return v_id;
end $$;
