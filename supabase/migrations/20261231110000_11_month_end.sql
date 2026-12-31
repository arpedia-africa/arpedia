-- Flow 11 · rules 11 and 27: this month's earnings include the month's last days.
-- The end was the start plus one month, added in UTC. A month starts at 11 pm UTC the evening before,
-- so December ran from 30 Nov 11 pm to 30 Dec 11 pm and earnings on the 31st were in no month at all
-- (March lost three days). Payouts were right: they use _cycle_end. No money moves here.
create function public._month_end(p_month date) returns timestamptz
language sql stable set search_path = '' as $$
  select public._month_start((date_trunc('month', coalesce(p_month, (now() at time zone 'Africa/Lagos')::date)::timestamp)
                              + interval '1 month')::date)
$$;
revoke all on function public._month_end(date) from public, anon, authenticated;

CREATE OR REPLACE FUNCTION public._author_month(p_author uuid, p_month date)
 RETURNS jsonb
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
  with r as (
    select * from public._author_earning_rows(p_author, public._month_start(p_month),
                                              public._month_end(p_month))
  )
  select jsonb_build_object(
    'month', to_char(public._month_start(p_month) at time zone 'Africa/Lagos', 'YYYY-MM'),
    'credits', coalesce(sum(credits), 0),
    'earned_kobo', coalesce(sum(earned_kobo), 0),
    'unlock_all_credits', coalesce(sum(credits) filter (where reason = 'unlock_all'), 0),
    'unlock_all_kobo', coalesce(sum(earned_kobo) filter (where reason = 'unlock_all'), 0),
    'paygo_credits', coalesce(sum(credits) filter (where reason in ('chapter', 'undo')), 0),
    'paygo_kobo', coalesce(sum(earned_kobo) filter (where reason in ('chapter', 'undo')), 0),
    'tips_credits', coalesce(sum(credits) filter (where reason in ('tip', 'message')), 0),
    'tips_kobo', coalesce(sum(earned_kobo) filter (where reason in ('tip', 'message')), 0),
    'refund_kobo', coalesce(sum(earned_kobo) filter (where reason = 'refund'), 0)
  ) from r
$function$
;

CREATE OR REPLACE FUNCTION public.studio_home()
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_uid uuid := auth.uid();
  a public.author_profiles;
  v_from timestamptz := public._month_start(null);
  v_month jsonb;
  v_books jsonb;
  v_counts jsonb;
  v_followers int := 0;
  v_minutes int := 0;
  v_banner boolean;
  st public.earning_settings := public._earning_settings();
begin
  select * into a from public.author_profiles where user_id = v_uid;
  if a.user_id is null then
    raise exception 'not_author' using errcode = 'P0001';
  end if;
  v_month := public._author_month(v_uid, null);
  select coalesce(jsonb_agg(jsonb_build_object(
           'book_id', b.id, 'title', b.title, 'credits', coalesce(e.credits, 0),
           'earned_kobo', coalesce(e.kobo, 0)) order by coalesce(e.kobo, 0) desc, b.title), '[]')
  into v_books
  from public.books b
  left join (
    select book_id, sum(credits)::int as credits, sum(earned_kobo)::bigint as kobo
    from public._author_earning_rows(v_uid, v_from, public._month_end(null))
    where book_id is not null group by book_id
  ) e on e.book_id = b.id
  where b.author_id = v_uid and b.status = 'live';
  select jsonb_build_object(
    'live', count(*) filter (where b.status = 'live'),
    'all', count(*),
    'in_review', count(*) filter (where exists (
      select 1 from public.book_revisions r where r.book_id = b.id
        and r.status in ('processing', 'with_desk', 'needs_fixes', 'ready_for_review'))),
    'changes_requested', count(*) filter (where exists (
      select 1 from public.book_revisions r where r.book_id = b.id and r.status = 'sent_back'
        and r.revision_no = (select max(revision_no) from public.book_revisions x where x.book_id = b.id))),
    -- Never-published books whose latest revision is still a draft (not in review or sent back).
    'drafts', count(*) filter (where b.status = 'draft' and coalesce((
      select r.status from public.book_revisions r where r.book_id = b.id
      order by r.revision_no desc limit 1), 'draft') = 'draft'))
  into v_counts
  from public.books b where b.author_id = v_uid;
  -- Follows (flows 03/08) and reading minutes (flow 04) are read when those tables exist.
  if to_regclass('public.follows') is not null then
    execute 'select count(*)::int from public.follows where followee_id = $1' into v_followers using v_uid;
  end if;
  if to_regclass('public.reading_days') is not null then
    execute 'select coalesce(sum(d.minutes), 0)::int from public.reading_days d
             join public.books b on b.id = d.book_id
             where b.author_id = $1 and d.day >= $2::date and d.user_id <> $1'
      into v_minutes using v_uid, v_from;
  end if;
  v_banner := a.approved_at > now() - interval '14 days'
              and not exists (select 1 from public.books b where b.author_id = v_uid);
  return jsonb_build_object(
    'pen_name', a.pen_name, 'status', a.status, 'suspended_reason', a.suspended_reason,
    'approved_at', a.approved_at, 'show_approval_banner', v_banner,
    'month', v_month, 'books', v_books, 'book_counts', v_counts,
    'followers', v_followers, 'minutes_read', v_minutes,
    'club_group_id', a.club_group_id, 'payouts_paused', a.payouts_paused,
    'payout_account_status', public._studio_account_status(v_uid),
    'min_payout_kobo', st.min_payout_kobo,
    'hold_days', st.hold_days,
    'payout_day', st.payout_day,
    'next_payout', public._studio_next_payout(v_uid)
  );
end $function$
;

