-- Covers everywhere in the app: five reads that listed books without their cover now carry
-- `cover_key`, and authors can see the covers of their own unpublished books in the Studio.
-- Each function below is its current version with `cover_key` added; nothing else changes.

-- s-all-set: the #1 book step.
CREATE OR REPLACE FUNCTION public.get_all_set()
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  uid uuid := auth.uid();
  g_credits int;
  g_plan text;
  g_at timestamptz;
  s_plan text;
  s_end timestamptz;
  s_renews boolean;
begin
  if uid is null then
    raise exception 'sign in first' using errcode = '42501';
  end if;
  select l.delta, l.ref_id, l.created_at into g_credits, g_plan, g_at
    from public.credit_ledger l
    where l.user_id = uid and l.reason = 'plan_grant' and l.delta > 0
    order by l.created_at desc limit 1;
  -- A plan cancelled or paused inside its paid period is still the plan, but it does not renew.
  select s.plan_code, s.period_end, s.status in ('active', 'grace', 'billing_retry')
    into s_plan, s_end, s_renews
    from public.subscriptions s
    where s.user_id = uid
      and (s.status in ('active', 'grace', 'billing_retry')
           or (s.status in ('cancelled', 'paused') and s.period_end > now()))
    order by s.period_end desc limit 1;
  return jsonb_build_object(
    'credits', g_credits,
    'plan', coalesce(s_plan, g_plan),
    'granted_at', g_at,
    'renews_at', case when s_renews then s_end end,
    -- Null without a subscription row; false when it will not renew.
    'renewing', s_renews,
    'book', (
      select jsonb_build_object('id', b.id, 'title', b.title, 'price', r.price_credits, 'cover_key', r.cover_key)
      from public.books b
      left join public.book_revisions r on r.id = b.current_revision_id
      where b.status = 'live'
      order by (select count(*) from public.entitlements e
                where e.book_id = b.id and e.created_at > now() - interval '7 days') desc,
               (select count(*) from public.entitlements e where e.book_id = b.id) desc,
               b.title
      limit 1),
    'author', (
      select jsonb_build_object('id', p.id, 'name', p.full_name, 'genre', a.genre, 'books', a.books)
      from (
        select b.author_id, count(*) as books, min(b.genres[1]) as genre,
          sum((select count(*) from public.entitlements e where e.book_id = b.id)) as reads
        from public.books b where b.status = 'live'
        group by b.author_id
      ) a join public.profiles p on p.id = a.author_id
      where p.id <> uid and p.deleted_at is null
      order by a.reads desc, a.books desc, p.full_name
      limit 1)
  );
end $function$
;

-- s-plans-onboard: the three fanned covers.
CREATE OR REPLACE FUNCTION public.get_onboarding_paywall()
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  uid uuid := auth.uid();
  picked text[];
  first_name text;
begin
  if uid is null then
    raise exception 'sign in first' using errcode = '42501';
  end if;
  select split_part(btrim(full_name), ' ', 1) into first_name from public.profiles where id = uid;
  select array_agg(g.name order by g.position) into picked
    from public.user_genres ug join public.genres g on g.id = ug.genre_id
    where ug.user_id = uid and g.visible;
  -- Picks with no live books yet read as no picks (never "0 books in …").
  if not exists (select 1 from public.books b where b.status = 'live' and b.genres && picked) then
    picked := null;
  end if;
  return jsonb_build_object(
    'first_name', nullif(first_name, ''),
    'genres', to_jsonb(coalesce(picked, '{}')),
    'book_count', (select count(*) from public.books b
                   where b.status = 'live' and (picked is null or b.genres && picked)),
    'covers', coalesce((
      select jsonb_agg(jsonb_build_object('id', x.id, 'title', x.title, 'author', x.author,
                                          'cover_key', x.cover_key) order by x.reads desc, x.title)
      from (
        select b.id, b.title, p.full_name as author, r.cover_key,
          (select count(*) from public.entitlements e where e.book_id = b.id) as reads
        from public.books b join public.profiles p on p.id = b.author_id
        left join public.book_revisions r on r.id = b.current_revision_id
        where b.status = 'live' and (picked is null or b.genres && picked)
        order by reads desc, b.title
        limit 3
      ) x), '[]'::jsonb)
  );
end $function$
;

-- s-my-highlights: a cover per book group.
CREATE OR REPLACE FUNCTION public.list_collection(p_kind text, p_cursor text DEFAULT NULL::text, p_query text DEFAULT NULL::text, p_limit integer DEFAULT 20)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  uid uuid := public._me();
  q text := nullif(btrim(coalesce(p_query, '')), '');
  lim integer := least(greatest(coalesce(p_limit, 20), 1), 50);
  groups jsonb := '[]';
  cur_at timestamptz;
  cur_book uuid;
  last_at timestamptz;
  last_book uuid;
  nxt text;
  n_page integer := 0;
  total_items integer := 0;
  total_books integer := 0;
begin
  if p_kind is null or p_kind not in ('bookmark', 'highlight', 'note') then
    raise exception 'bad_kind' using errcode = '22023';
  end if;
  if p_cursor is not null then
    begin
      cur_at := split_part(p_cursor, '|', 1)::timestamptz;
      cur_book := split_part(p_cursor, '|', 2)::uuid;
    exception when others then
      raise exception 'bad_cursor' using errcode = '22023';
    end;
  end if;
  if q is not null then
    q := '%' || replace(replace(replace(left(q, 80), '\', '\\'), '%', '\%'), '_', '\_') || '%';
  end if;
  if to_regclass('public.annotations') is not null then
    select count(*), count(distinct book_id) into total_items, total_books
    from public.annotations
    where user_id = uid and kind = p_kind and deleted_at is null
      and (q is null or quote ilike q or note_text ilike q);

    with items as (
      select a.* from public.annotations a
      where a.user_id = uid and a.kind = p_kind and a.deleted_at is null
        and (q is null or a.quote ilike q or a.note_text ilike q)
    ), per_book as (
      select book_id, max(created_at) as latest from items group by book_id
    ), page as (
      select * from per_book
      where cur_at is null or latest < cur_at or (latest = cur_at and book_id > cur_book)
      order by latest desc, book_id
      limit lim
    )
    select coalesce(jsonb_agg(jsonb_build_object(
        'book_id', b.id, 'title', b.title, 'author', ap.full_name, 'latest', pg.latest,
        'cover_key', (select r.cover_key from public.book_revisions r where r.id = b.current_revision_id),
        'highlights', (select count(*) from public.annotations x where x.user_id = uid and x.book_id = b.id
                       and x.kind = 'highlight' and x.deleted_at is null),
        'notes', (select count(*) from public.annotations x where x.user_id = uid and x.book_id = b.id
                  and x.kind = 'note' and x.deleted_at is null),
        'owned', exists (select 1 from public.entitlements e where e.user_id = uid and e.book_id = b.id
                         and e.revoked_at is null),
        'items', (select jsonb_agg(jsonb_build_object(
            'id', i.id, 'kind', i.kind, 'color', i.color, 'quote', i.quote, 'note', i.note_text,
            'cfi', i.cfi_range, 'chapter_uid', i.chapter_uid,
            'chapter_ord', (select c.ord from public.chapters c
                            where c.chapter_uid = i.chapter_uid and c.revision_id = coalesce(i.revision_id, b.current_revision_id)
                            limit 1),
            'shared_group_id', i.shared_group_id, 'created_at', i.created_at)
            order by i.created_at desc)
          from items i where i.book_id = b.id)
      ) order by pg.latest desc, b.id), '[]'),
      (array_agg(pg.latest order by pg.latest desc, b.id))[count(*)],
      (array_agg(b.id order by pg.latest desc, b.id))[count(*)], count(*)
    into groups, last_at, last_book, n_page
    from page pg
    join public.books b on b.id = pg.book_id
    join public.profiles ap on ap.id = b.author_id;
    -- Another page exists when a group after this page's last one (in page order) is left.
    if n_page = lim and exists (
      select 1 from public.annotations a
      where a.user_id = uid and a.kind = p_kind and a.deleted_at is null
        and (q is null or a.quote ilike q or a.note_text ilike q)
      group by a.book_id
      having max(a.created_at) < last_at or (max(a.created_at) = last_at and a.book_id > last_book)) then
      nxt := last_at::text || '|' || last_book::text;
    end if;
  end if;
  return jsonb_build_object('kind', p_kind, 'groups', groups, 'next', nxt,
    'items', total_items, 'books', total_books, 'counts', public._annotation_counts(uid));
end $function$
;

-- Author Studio: the newest revision's cover once its file has arrived, else the live one.
CREATE OR REPLACE FUNCTION public.studio_books()
 RETURNS jsonb
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
  select coalesce(jsonb_agg(x order by x ->> 'updated_at' desc), '[]') from (
    select jsonb_build_object(
      'book_id', b.id, 'title', b.title, 'book_status', b.status, 'updated_at', greatest(b.updated_at, r.updated_at),
      'revision_id', r.id, 'revision_no', r.revision_no, 'revision_status', r.status, 'draft_step', r.draft_step,
      'cover_key', case when r.cover_sha256 is not null then r.cover_key else cur.cover_key end,
      'price_credits', coalesce(r.price_credits, cur.price_credits), 'live_revision_no', cur.revision_no,
      'chapters', (select count(*) from public.chapters c where c.revision_id = coalesce(cur.id, r.id)),
      'author_status',
        case
          when b.status = 'taken_down' then 'taken_down'
          when b.status = 'rejected' or r.status = 'rejected' then 'rejected'
          when r.status = 'sent_back' then 'changes_requested'
          when r.status in ('processing', 'with_desk', 'needs_fixes', 'ready_for_review') then
            case when b.status = 'live' then 'update_in_review' else 'in_review' end
          when r.status = 'draft' then case when b.status = 'live' then 'update_draft' else 'draft' end
          when b.status = 'scheduled' then 'scheduled'
          when b.status = 'unpublished' then 'unpublished'
          when b.status = 'live' then 'live'
          else 'draft'
        end,
      'issues', (select coalesce(jsonb_agg(f.message order by f.created_at), '[]')
                 from public.book_flags f where f.revision_id = r.id and f.status = 'open'),
      'unpublish_reason', b.unpublish_reason
    ) as x
    from public.books b
    join lateral (select * from public.book_revisions r where r.book_id = b.id
                  order by r.revision_no desc limit 1) r on true
    left join public.book_revisions cur on cur.id = b.current_revision_id
    where b.author_id = auth.uid()
  ) t
$function$
;

-- s-author Books tab. A new column needs a drop, so the grants are set again.
drop function public.get_author_books(uuid);
CREATE OR REPLACE FUNCTION public.get_author_books(p_author uuid)
 RETURNS TABLE(id uuid, title text, genres text[], avg_rating numeric, rating_count integer, price_credits integer, cover_key text)
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
  select b.id, b.title, b.genres, case when coalesce(r.count, 0) >= 5 then round(r.avg, 1) end,
         coalesce(r.count, 0)::int, e.effective_price::int, v.cover_key
  from public.books b
  left join public.book_revisions v on v.id = b.current_revision_id
  left join public.book_rating_stats r on r.book_id = b.id
  left join public.book_effective e on e.book_id = b.id
  where b.author_id = p_author and b.status = 'live' and auth.uid() is not null
  order by b.created_at desc
$function$
;

revoke all on function public.get_author_books(uuid) from public, anon;
grant execute on function public.get_author_books(uuid) to authenticated, service_role;

-- `GET /v1/covers/mine/{id}`: the cover key when `p_user` wrote the book, whatever its state.
-- `p_rev` is a revision's id or a cover's own id, as in `public_cover_key`.
create function public.own_cover_key(p_rev uuid, p_user uuid)
returns text language sql stable security definer set search_path = '' as $$
  select r.cover_key
  from public.book_revisions r
  join public.books b on b.id = r.book_id
  where b.author_id = p_user
    and r.cover_key is not null
    and (r.id = p_rev or r.cover_key = format('src/%s/cover', p_rev))
  order by (r.cover_key = format('src/%s/cover', p_rev)) desc
  limit 1
$$;
revoke all on function public.own_cover_key(uuid, uuid) from public, anon, authenticated;
grant execute on function public.own_cover_key(uuid, uuid) to service_role;
