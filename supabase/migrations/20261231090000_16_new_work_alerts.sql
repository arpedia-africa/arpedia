-- Flow 16 · rule 40: Publishers and Super admins hear about new author applications and new books,
-- by email, on their phone and in the bell. The api Worker writes the messages
-- (workers/api/src/routes/15/notify.ts). Release the Worker first: an older one drops `book_arrived`.

-- ─── Two more switches on My account ────────────────────────────────────────
alter table public.staff_alert_prefs drop constraint staff_alert_prefs_kind_check;
alter table public.staff_alert_prefs add constraint staff_alert_prefs_kind_check check (kind in (
  'high_severity_reports', 'failed_payouts', 'copyright_claims', 'new_applications', 'new_books',
  'applications_waiting', 'system_health'));

-- ─── The phone notification ─────────────────────────────────────────────────
insert into public.push_types (key, label, category, can_reader_disable, automatic, can_switch_off, quiet_action,
                               capped, collapse_key, ttl_seconds, title_template, body_template, enabled) values
  ('staff_alert', 'Staff alerts (applications and books)', 'account', false, true, true, 'hold', false, null, 345600,
   '{{title}}', '{{body}}', true)
on conflict (key) do nothing;

-- ─── A book an author sent has arrived ──────────────────────────────────────
-- Uploaded by the author, not by staff for them (staff edits and staff uploads alert nobody).
create function public._sent_by_author(r public.book_revisions, p_author uuid) returns boolean
language sql immutable set search_path = '' as $$
  select r.created_via <> 'staff' and coalesce(r.uploaded_by, p_author) = p_author
$$;
revoke all on function public._sent_by_author(public.book_revisions, uuid) from public, anon, authenticated;

-- Checked and routed (review or fixes), or sent to the desk because the file needs converting by hand.
-- Fast-lane updates go live without passing here. A file that breaks during checking already alerts
-- the desk (`desk_job`), so it is left out.
create function public._book_arrived() returns trigger
language plpgsql security definer set search_path = '' as $$
declare
  v_author uuid;
begin
  select author_id into v_author from public.books where id = new.book_id;
  if public._sent_by_author(new, v_author) then
    perform public._notify('book_arrived', jsonb_build_object('book_id', new.book_id, 'revision_id', new.id,
      'status', new.status, 'update', new.base_revision_id is not null));
  end if;
  return null;
end $$;
revoke all on function public._book_arrived() from public, anon, authenticated;

create trigger book_revisions_arrived after update of status on public.book_revisions
for each row when ((old.status = 'processing' and new.status in ('ready_for_review', 'needs_fixes'))
                or (old.status = 'draft' and new.status = 'with_desk'))
execute function public._book_arrived();

-- ─── My account and the bell ────────────────────────────────────────────────
create or replace function public.get_my_account()
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  uid uuid := auth.uid();
  s public.staff_roles;
begin
  select * into s from public.staff_roles where user_id = uid and active;
  if not found then
    raise exception 'Not allowed' using errcode = 'insufficient_privilege';
  end if;
  return jsonb_build_object(
    'name', (select full_name from public.profiles where id = uid),
    'email', (select email from auth.users where id = uid),
    'phone', s.phone, 'role', s.role,
    'mfa_enrolled_at', (select min(f.created_at) from auth.mfa_factors f where f.user_id = uid
                        and f.factor_type = 'totp' and f.status = 'verified'),
    'backup_codes_left', (select count(*) from public.staff_backup_codes b where b.user_id = uid and b.used_at is null),
    'alerts', (select jsonb_object_agg(k, coalesce(a.enabled, true) or k = 'high_severity_reports')
               from unnest(array['high_severity_reports', 'failed_payouts', 'copyright_claims',
                                 'new_applications', 'new_books', 'applications_waiting',
                                 'system_health']) k
               left join public.staff_alert_prefs a on a.user_id = uid and a.kind = k),
    'sessions', (select coalesce(jsonb_agg(jsonb_build_object('id', x.id, 'created_at', x.created_at,
                   'refreshed_at', coalesce(x.refreshed_at, x.updated_at), 'user_agent', x.user_agent,
                   'ip', host(x.ip), 'current', x.id::text = auth.jwt() ->> 'session_id')
                   order by coalesce(x.refreshed_at, x.updated_at) desc nulls last), '[]')
                 from auth.sessions x where x.user_id = uid));
end $function$;

create or replace function public.get_staff_alerts()
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  uid uuid := auth.uid();
  v_since timestamptz;
  v_items jsonb;
begin
  if not (public.is_staff() and public.staff_mfa_ok()) then
    raise exception 'Not allowed' using errcode = 'insufficient_privilege';
  end if;
  v_since := greatest(
    coalesce((select r.read_at from public.staff_alert_reads r where r.user_id = uid), '-infinity'),
    coalesce((select u.last_sign_in_at from auth.users u where u.id = uid), '-infinity'));

  with a as (
    -- Open high-severity reports.
    select 'high_severity_reports' as kind, r.created_at as at, 'err' as tone, '/reports/' || r.id as href,
      'High-severity report: ' || case r.reason
        when 'spam' then 'spam' when 'harassment' then 'harassment' when 'hate' then 'hate speech'
        when 'sexual' then 'sexual content' when 'violence' then 'threat or violence'
        when 'self_harm' then 'self-harm' when 'copyright' then 'copyright' when 'spoilers' then 'spoilers'
        when 'impersonation' then 'impersonation' else 'other' end
        || ' in ' || case r.content_type
        when 'message' then case g.kind when 'room' then 'a reading room' else 'a club chat' end
        when 'dm' then 'a direct message' when 'review' then 'a review'
        when 'discussion_comment' then 'a discussion' when 'post_comment' then 'a post comment'
        when 'author_post' then 'an author post' when 'profile' then 'a profile' else 'a book' end as title,
      coalesce(case g.kind when 'room' then 'Reading room "' || g.name || '"' when 'dm' then null else g.name end,
               b.title, r.ref) as detail
    from public.reports r
    left join public.groups g on g.id = r.group_id
    left join public.books b on b.id = r.book_id
    where r.severity = 'high' and r.status <> 'resolved' and r.created_at > now() - interval '7 days'
      and public.has_permission('moderate_reports') and public._staff_alert_on(uid, 'high_severity_reports')
    union all
    -- Failed transfers nobody has retried yet, as one line.
    select 'failed_payouts', max(coalesce(p.settled_at, p.sent_at, p.queued_at)), 'err', '/payouts',
      count(*) || case when count(*) = 1 then ' payout failed at Flutterwave' else ' payouts failed at Flutterwave' end,
      coalesce(mode() within group (order by p.failure_reason), 'Check the payout for the reason')
    from public.payouts p
    where p.status = 'failed' and coalesce(p.settled_at, p.sent_at, p.queued_at) > now() - interval '7 days'
      and not exists (select 1 from public.payouts n where n.retry_of = p.id)
      and public.has_permission('release_payouts') and public._staff_alert_on(uid, 'failed_payouts')
    having count(*) > 0
    union all
    -- New copyright claims.
    select 'copyright_claims', c.created_at, 'org', '/claims/' || c.id,
      'New copyright claim on ' || b.title, 'From ' || c.claimant_name
    from public.copyright_claims c join public.books b on b.id = c.book_id
    where c.status = 'new' and c.created_at > now() - interval '14 days'
      and public.has_permission('decide_claims') and public._staff_alert_on(uid, 'copyright_claims')
    union all
    -- Author applications that just came in (after 5 days they join the late line below).
    (select 'new_applications', x.submitted_at, 'org', '/applications/' || x.id,
      'New author application: ' || coalesce(nullif(btrim(p.full_name), ''), 'someone'),
      case when x.assigned_to is null then 'Assigned to nobody' else 'Assigned' end
    from public.author_applications x left join public.profiles p on p.id = x.user_id
    where x.status = 'new' and x.submitted_at >= now() - interval '5 days'
      and public.has_permission('approve_books') and public._staff_alert_on(uid, 'new_applications')
    order by x.submitted_at desc limit 10)
    union all
    -- Books and updates authors sent that still wait for staff.
    (select 'new_books', t.at, 'org', t.href, t.title, t.detail from (
      select case r.status when 'with_desk' then coalesce((r.steps ->> 'received')::timestamptz, r.created_at)
                           else coalesce(r.routed_at, r.submitted_at, r.created_at) end as at,
        case r.status when 'ready_for_review' then '/books/' || b.id
                        || case when r.base_revision_id is null then '/review' else '/revisions' end
                      when 'needs_fixes' then '/books/' || b.id || '/fix' else '/books/processing' end as href,
        case when r.base_revision_id is null then 'New book: ' else 'Book update: ' end || b.title as title,
        case r.status when 'ready_for_review' then 'Ready for review'
                      when 'needs_fixes' then 'Needs fixes before review' else 'Waiting for the conversion desk' end as detail
      from public.book_revisions r join public.books b on b.id = r.book_id
      where r.status in ('ready_for_review', 'needs_fixes', 'with_desk') and public._sent_by_author(r, b.author_id)) t
    where t.at > now() - interval '14 days'
      and public.has_permission('approve_books') and public._staff_alert_on(uid, 'new_books')
    order by t.at desc limit 10)
    union all
    -- Applications past the 5-day review promise, as one line; "new" from when the latest went late.
    select 'applications_waiting', max(x.submitted_at) + interval '5 days', 'org', '/applications',
      count(*) || case when count(*) = 1 then ' author application is past 5 days'
                       else ' author applications are past 5 days' end,
      case when count(x.assigned_to) = 0 then 'Assigned to nobody'
           when count(x.assigned_to) = count(*) then 'All assigned'
           else (count(*) - count(x.assigned_to)) || ' assigned to nobody' end
    from public.author_applications x
    where x.status in ('new', 'needs_info') and x.submitted_at < now() - interval '5 days'
      and public.has_permission('approve_books') and public._staff_alert_on(uid, 'applications_waiting')
    having count(*) > 0
    union all
    -- Integrations that aren't working.
    select 'system_health', coalesce(h.checked_at, h.last_event_at, now()),
      case h.status when 'failing' then 'err' else 'org' end, '/integrations',
      h.label || case h.status when 'failing' then ' is failing' else ' is having problems' end,
      coalesce(h.error_note, h.last_event_text, 'See Integrations')
    from public.integration_health h
    where h.status <> 'working'
      and public.has_permission('manage_settings') and public._staff_alert_on(uid, 'system_health')
  )
  select coalesce(jsonb_agg(jsonb_build_object('kind', kind, 'at', at, 'tone', tone, 'href', href,
           'title', title, 'detail', detail, 'new', at > v_since) order by at desc), '[]')
    into v_items
  from (select * from a order by at desc limit 20) t;

  return jsonb_build_object('items', v_items,
    'new_count', (select count(*) from jsonb_array_elements(v_items) e where (e ->> 'new')::boolean));
end $function$;
