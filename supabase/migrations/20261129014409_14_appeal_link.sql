-- Flow 14 rule 22 (spec check 14-20): "A suspended reader can still open a link to appeal." A
-- suspension or ban ends every session and blocks sign-in, so the app's Appeal can't be reached.
-- The decision email now carries a one-time link (like the verify email): the api Worker's
-- /v1/appeal page takes the appeal without a sign-in. Only the token's hash is stored; it works
-- for that one decision, once, within the 14-day appeal window.

create table public.appeal_links (
  token_hash text primary key,
  user_id uuid not null references public.profiles (id) on delete cascade,
  action_id uuid not null references public.moderation_actions (id) on delete cascade,
  expires_at timestamptz not null,
  used_at timestamptz,
  created_at timestamptz not null default now()
);
create index appeal_links_action_idx on public.appeal_links (action_id);
alter table public.appeal_links enable row level security;
revoke all on public.appeal_links from public, anon, authenticated;

-- The appeal itself, for a given user. create_appeal (the app, signed in) and appeal_by_link (the
-- email page, service role) both go through it, so the rules can't drift apart. Body unchanged
-- from 20261127152752_14_appeal_subjects.sql.
create function public._create_appeal_for(p_uid uuid, p_subject_type public.appeal_subject, p_subject_id uuid,
                                          p_text text)
returns uuid
language plpgsql security definer set search_path = '' as $$
declare
  v_at timestamptz;
  v_decider uuid;
  v_id uuid;
begin
  if p_subject_type = 'sanction' then
    select s.created_at, a.decided_by into v_at, v_decider
    from public.user_sanctions s left join public.moderation_actions a on a.id = s.action_id
    where s.id = p_subject_id and s.user_id = p_uid and s.state in ('active', 'ended');
  elsif p_subject_type = 'content_removal' then
    select a.created_at, a.decided_by into v_at, v_decider from public.moderation_actions a
    where a.id = p_subject_id and a.target_user_id = p_uid and a.undone_at is null
      and a.action in ('remove', 'mark_spoiler', 'warn', 'mute', 'suspend', 'ban');
  elsif p_subject_type = 'book_rejection' then
    select rv.updated_at,
           (select l.actor_id from public.audit_log l
            where l.action = 'book.reject' and l.object_type = 'book_revision' and l.object_id = rv.id::text
            order by l.at desc limit 1)
      into v_at, v_decider
    from public.book_revisions rv join public.books b on b.id = rv.book_id
    where rv.id = p_subject_id and b.author_id = p_uid and rv.status = 'rejected';
  elsif p_subject_type = 'application' then
    select ap.decided_at, ap.decided_by into v_at, v_decider from public.author_applications ap
    where ap.id = p_subject_id and ap.user_id = p_uid and ap.status = 'rejected';
  else
    raise exception 'unsupported_subject' using errcode = '0A000';
  end if;
  if v_at is null then
    raise exception 'not_found' using errcode = 'P0002';
  end if;
  if v_at < now() - interval '14 days' then
    raise exception 'appeal_window_closed' using errcode = '22023';
  end if;
  begin
    insert into public.appeals (user_id, subject_type, subject_id, original_decider, text)
    values (p_uid, p_subject_type, p_subject_id, v_decider, btrim(p_text)) returning id into v_id;
  exception when unique_violation then
    raise exception 'already_appealed' using errcode = '23505';
  end;
  return v_id;
end $$;
revoke all on function public._create_appeal_for(uuid, public.appeal_subject, uuid, text)
  from public, anon, authenticated, service_role;

create or replace function public.create_appeal(p_subject_type public.appeal_subject, p_subject_id uuid, p_text text)
returns uuid
language plpgsql security definer set search_path = '' as $$
begin
  if auth.uid() is null then
    raise exception 'create_appeal: sign in' using errcode = 'insufficient_privilege';
  end if;
  return public._create_appeal_for(auth.uid(), p_subject_type, p_subject_id, p_text);
end $$;

-- Service role (the notification dispatcher, when it sends the decision email): a fresh token
-- for this decision, or null when it can't be appealed (undone, not this user's, window closed).
-- A new email for the same decision replaces the earlier link.
create function public.issue_appeal_link(p_user uuid, p_action uuid) returns text
language plpgsql security definer set search_path = '' as $$
declare
  v_at timestamptz;
  v_token text := encode(extensions.gen_random_bytes(24), 'hex');
begin
  perform public._require_service('issue_appeal_link');
  select a.created_at into v_at from public.moderation_actions a
  where a.id = p_action and a.target_user_id = p_user and a.undone_at is null
    and a.action in ('remove', 'mark_spoiler', 'warn', 'mute', 'suspend', 'ban');
  if v_at is null or v_at < now() - interval '14 days' then
    return null;
  end if;
  delete from public.appeal_links where action_id = p_action and user_id = p_user;
  insert into public.appeal_links (token_hash, user_id, action_id, expires_at)
  values (encode(extensions.digest(v_token, 'sha256'), 'hex'), p_user, p_action, v_at + interval '14 days');
  return v_token;
end $$;

-- Service role (the appeal page): what the token is for, so the page can say it before the reader
-- writes anything. {state: 'open' | 'used' | 'expired' | 'invalid', action, ends_at}.
create function public.appeal_link_info(p_token text) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  l public.appeal_links;
  a public.moderation_actions;
begin
  perform public._require_service('appeal_link_info');
  if p_token is null or p_token !~ '^[0-9a-f]{48}$' then
    return jsonb_build_object('state', 'invalid');
  end if;
  select * into l from public.appeal_links where token_hash = encode(extensions.digest(p_token, 'sha256'), 'hex');
  if l.token_hash is null then
    return jsonb_build_object('state', 'invalid');
  end if;
  select * into a from public.moderation_actions where id = l.action_id;
  return jsonb_build_object(
    'state', case
      when l.used_at is not null
        or exists (select 1 from public.appeals x where x.user_id = l.user_id and x.subject_type = 'content_removal'
                   and x.subject_id = l.action_id) then 'used'
      when l.expires_at < now() or a.undone_at is not null then 'expired'
      else 'open' end,
    'action', a.action,
    'ends_at', (select s.ends_at from public.user_sanctions s where s.action_id = a.id
                order by s.ends_at desc nulls first limit 1));
end $$;

-- Service role (the appeal page's Send): the appeal, as the person the link was made for.
-- Raises invalid_link, link_used or appeal_window_closed; the appeal rules raise the rest.
create function public.appeal_by_link(p_token text, p_text text) returns uuid
language plpgsql security definer set search_path = '' as $$
declare
  l public.appeal_links;
  v_id uuid;
begin
  perform public._require_service('appeal_by_link');
  if p_token is null or p_token !~ '^[0-9a-f]{48}$' then
    raise exception 'invalid_link' using errcode = 'P0002';
  end if;
  select * into l from public.appeal_links
  where token_hash = encode(extensions.digest(p_token, 'sha256'), 'hex') for update;
  if l.token_hash is null then
    raise exception 'invalid_link' using errcode = 'P0002';
  end if;
  if l.used_at is not null then
    raise exception 'link_used' using errcode = '23505';
  end if;
  if l.expires_at < now() then
    raise exception 'appeal_window_closed' using errcode = '22023';
  end if;
  v_id := public._create_appeal_for(l.user_id, 'content_removal', l.action_id, p_text);
  update public.appeal_links set used_at = now() where token_hash = l.token_hash;
  return v_id;
end $$;

revoke all on function public.issue_appeal_link(uuid, uuid), public.appeal_link_info(text),
  public.appeal_by_link(text, text) from public, anon, authenticated;
grant execute on function public.issue_appeal_link(uuid, uuid), public.appeal_link_info(text),
  public.appeal_by_link(text, text) to service_role;

-- The decision email names the link. A wording staff already changed is left alone (they can add
-- {{appeal_url}} in the editor); the seeded one gets a new version.
update public.email_templates set variables = array_append(variables, 'appeal_url')
where key = 'sanction_notice' and not ('appeal_url' = any (variables));

insert into public.email_template_versions (template_key, number, subject, preheader, body)
select v.template_key, v.number + 1, v.subject, v.preheader,
  'Hi {{first_name}},' || chr(10) || chr(10) || '{{message}}' || chr(10) || chr(10)
  || 'If you think we got it wrong, you can appeal within 14 days. You don''t need to sign in:' || chr(10)
  || '{{appeal_url}}' || chr(10) || chr(10) || 'The Arpedia team'
from public.email_template_versions v
where v.template_key = 'sanction_notice'
  and v.number = (select max(number) from public.email_template_versions where template_key = 'sanction_notice')
  and v.body = 'Hi {{first_name}},' || chr(10) || chr(10) || '{{message}}' || chr(10) || chr(10)
               || 'You can appeal from the app if you think we got it wrong.' || chr(10) || chr(10) || 'The Arpedia team';
