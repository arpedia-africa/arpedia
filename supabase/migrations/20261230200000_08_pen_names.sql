-- Authors are shown and found by their pen name everywhere, not only on their own page. Book cards, the
-- book page, the reader, the library, Home and search read profiles.full_name, so an author with a pen name
-- was listed under their real name and searching the pen name found nobody. The real name is no longer
-- searchable once a pen name is set. Function bodies are otherwise unchanged.

create or replace view public.catalog_books with (security_barrier) as
  select b.id, b.title, b.subtitle, b.author_id,
    coalesce(case when b.is_classic then b.original_author end, nullif(ap.pen_name, ''), p.full_name) as author_name,
    p.avatar_url as author_avatar,
    coalesce(b.genres[1], '') as genre, b.genres, r.words, r.pages, r.price_credits, r.cover_key,
    coalesce(r.published_at, b.created_at) as published_at,
    public.norm_query(b.title) as title_norm,
    public.norm_query(coalesce(case when b.is_classic then b.original_author end, nullif(ap.pen_name, ''), p.full_name)) as author_norm,
    b.is_free or b.is_classic as is_free
  from public.books b
  join public.book_revisions r on r.id = b.current_revision_id
  join public.profiles p on p.id = b.author_id
  left join public.author_profiles ap on ap.user_id = b.author_id
  where b.status = 'live' and r.price_credits is not null and b.claim_hold_at is null;

create or replace view public.search_catalog with (security_barrier) as
  select c.id, c.title, c.subtitle, c.author_id, c.author_name, c.author_avatar, c.genre, c.genres, c.words,
    c.pages, c.price_credits, c.cover_key, c.published_at, c.title_norm, c.author_norm,
    false as coming_soon, c.is_free
  from public.catalog_books c
  union all
  select b.id, b.title, b.subtitle, b.author_id,
    coalesce(case when b.is_classic then b.original_author end, nullif(ap.pen_name, ''), p.full_name), p.avatar_url,
    coalesce(b.genres[1], ''), b.genres, r.words, r.pages, r.price_credits, r.cover_key,
    coalesce(r.schedule_at, b.created_at), public.norm_query(b.title),
    public.norm_query(coalesce(case when b.is_classic then b.original_author end, nullif(ap.pen_name, ''), p.full_name)), true,
    b.is_free or b.is_classic
  from public.books b
  join public.profiles p on p.id = b.author_id
  left join public.author_profiles ap on ap.user_id = b.author_id
  join lateral (select * from public.book_revisions x
                where x.book_id = b.id and x.status = 'scheduled'
                order by x.created_at desc limit 1) r on true
  where b.status = 'scheduled' and b.claim_hold_at is null
    and exists (select 1 from public.search_settings s where s.show_unreleased);

CREATE OR REPLACE FUNCTION public._book_card(p_book uuid)
 RETURNS jsonb
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
  select jsonb_build_object('id', b.id, 'title', b.title, 'author', coalesce(case when b.is_classic then b.original_author end, public._author_name(b.author_id)), 'author_id', b.author_id,
    'genre', b.genres[1], 'cover_key', r.cover_key)
  from public.books b
  join public.profiles p on p.id = b.author_id
  left join public.book_revisions r on r.id = b.current_revision_id
  where b.id = p_book
$function$;

CREATE OR REPLACE FUNCTION public._get_book_page_base(p_book uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_user uuid := public._uid();
  b public.books;
  r public.book_revisions;
  v_price int;
  v_chapters int;
  v_chargeable int;
  v_owns boolean;
  v_paid int;
  v_progress public.reading_progress;
  v_top jsonb;
  v_related jsonb;
  v_first_unpaid jsonb;
begin
  select * into b from public.books where id = p_book;
  if not found then
    return null;
  end if;
  v_owns := public._owns_book(v_user, p_book);
  if b.status not in ('live', 'scheduled') and not (v_owns and b.access_removed_at is null) then
    return null;
  end if;
  -- A free book reads like an owned one (older app versions show Read, never a price).
  v_owns := v_owns or (b.status = 'live' and public._is_free(p_book));
  select * into r from public.book_revisions where id = b.current_revision_id;
  if b.status = 'scheduled' then
    select * into r from public.book_revisions where book_id = p_book and status = 'scheduled'
    order by revision_no desc limit 1;
  end if;

  select effective_price into v_price from public.book_effective where book_id = p_book;
  select count(*) filter (where kind = 'chapter'), count(*) filter (where price_credits > 0)
    into v_chapters, v_chargeable
  from public.chapters where revision_id = r.id;
  v_paid := public._chapter_paid(v_user, p_book);
  select * into v_progress from public.reading_progress where user_id = v_user and book_id = p_book;

  -- Pay as you read: the first chargeable chapter the reader hasn't paid for.
  select jsonb_build_object('ord', c.ord, 'chapter_uid', c.chapter_uid, 'price', c.price_credits)
    into v_first_unpaid
  from public.chapters c
  where not public._is_free(p_book) and c.revision_id = r.id and c.price_credits > 0
    and not exists (select 1 from public.entitlements e where e.user_id = v_user and e.book_id = p_book
                      and e.scope = 'chapter' and e.chapter_uid = c.chapter_uid and e.revoked_at is null)
  order by c.ord limit 1;

  -- Top review: most liked 4–5 star review with text, else the newest with text; never hidden ones.
  select public._review_json(x) into v_top from public.reviews x
  where x.book_id = p_book and x.status = 'visible' and coalesce(btrim(x.body), '') <> ''
    and not exists (select 1 from public.hidden_reviewers h where h.user_id = v_user and h.hidden_user_id = x.user_id)
  order by (x.stars >= 4) desc, case when x.stars >= 4 then x.likes_count end desc nulls last, x.created_at desc
  limit 1;

  -- Readers also loved: co-finished books, topped up with top-rated books of the same genre when
  -- fewer than 4; owned books last.
  with rel as (
    select br.related_book_id as id, br.score::numeric as score, 0 as tier
    from public.book_related br join public.books x on x.id = br.related_book_id and x.status = 'live'
    where br.book_id = p_book
    union all
    select x.id, coalesce(s.avg, 0), 1
    from public.books x left join public.book_rating_stats s on s.book_id = x.id
    where x.status = 'live' and x.id <> p_book and x.genres && b.genres
      and (select count(*) from public.book_related where book_id = p_book) < 4
  ), picked as (
    select distinct on (id) id, score, tier from rel order by id, tier
  ), ranked as (
    select id, public._owns_book(v_user, id) as owned, tier, score from picked
    order by public._owns_book(v_user, id), tier, score desc limit 8
  )
  select coalesce(jsonb_agg(public._book_card(id) || jsonb_build_object('owned', owned)
                            order by owned, tier, score desc), '[]')
    into v_related from ranked;

  return jsonb_build_object(
    'book', jsonb_build_object('id', b.id, 'title', b.title, 'subtitle', b.subtitle, 'description', b.description,
      'genres', b.genres, 'tags', b.tags[1:4], 'status', b.status, 'cover_key', r.cover_key,
      'author', jsonb_build_object('id', b.author_id, 'name', coalesce(case when b.is_classic then b.original_author end, public._author_name(b.author_id)))),
    'coming_soon', b.status = 'scheduled',
    'pages', r.pages, 'words', r.words,
    'read_minutes', (round(coalesce(r.words, 0) / 230.0 / 5) * 5)::int,
    'price', v_price,
    'chapters', v_chapters,
    'chargeable_chapters', v_chargeable,
    'per_chapter', case when v_chargeable > 0 then round(v_price::numeric / v_chargeable)::int end,
    'preview_percent', (select effective_preview_percent from public.book_effective where book_id = p_book),
    'rating', (select jsonb_build_object('avg', s.avg, 'count', s.count,
                 'h', jsonb_build_array(s.h1, s.h2, s.h3, s.h4, s.h5))
               from public.book_rating_stats s where s.book_id = p_book),
    'reads', b.reads_count, 'comments', b.comments_count,
    'top_review', v_top,
    'my_review', (select public._review_json(x) from public.reviews x where x.book_id = p_book and x.user_id = v_user),
    'owns_book', v_owns,
    'is_free', public._is_free(p_book),
    'paid_credits', v_paid,
    'remaining', case when v_owns then 0 else public._remaining(v_user, p_book) end,
    'first_unpaid', v_first_unpaid,
    -- Unpaid chapter prices in reading order, for "your N credits cover the next k chapters" (rule 27).
    'unpaid_prices', case when v_owns then '[]'::jsonb else (
      select coalesce(jsonb_agg(c.price_credits order by c.ord), '[]')
      from public.chapters c
      where c.revision_id = r.id and c.price_credits > 0
        and not exists (select 1 from public.entitlements e where e.user_id = v_user and e.book_id = p_book
                          and e.scope = 'chapter' and e.chapter_uid = c.chapter_uid and e.revoked_at is null)) end,
    'progress', case when v_progress.user_id is null then null else jsonb_build_object(
      'percent', v_progress.percent, 'max_percent', v_progress.max_percent,
      'chapter_ord', v_progress.chapter_ord, 'finished_at', v_progress.finished_at) end,
    'balance', public._balance(v_user),
    'plan', public._plan_state(v_user),
    'following', exists (select 1 from public.follows where follower_id = v_user and followee_id = b.author_id),
    'is_author', b.author_id = v_user,
    'related', v_related
  );
end $function$;

CREATE OR REPLACE FUNCTION public._get_reader_state_base(p_book uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_user uuid := public._uid();
  b public.books;
  r public.book_revisions;
  v_owns boolean;
  v_price int;
  v_progress public.reading_progress;
begin
  r := public._readable_revision(v_user, p_book);
  select * into b from public.books where id = p_book;
  v_owns := public._is_free(p_book) or public._owns_book(v_user, p_book) or b.author_id = v_user;
  select effective_price into v_price from public.book_effective where book_id = p_book;
  select * into v_progress from public.reading_progress where user_id = v_user and book_id = p_book;

  return jsonb_build_object(
    'book', jsonb_build_object('id', b.id, 'title', b.title, 'status', b.status, 'cover_key', r.cover_key,
      'author', jsonb_build_object('id', b.author_id,
                                   'name', coalesce(case when b.is_classic then b.original_author end, public._author_name(b.author_id)))),
    'revision', jsonb_build_object('id', r.id, 'revision_no', r.revision_no, 'manifest_key', r.manifest_key,
      'artifact_prefix', r.artifact_prefix, 'words', r.words, 'pages', r.pages,
      'preview_cut', jsonb_build_object('chapter_uid', r.preview_cut_chapter_uid, 'para_id', r.preview_cut_para_id)),
    'chapters', (
      select coalesce(jsonb_agg(jsonb_build_object('chapter_uid', c.chapter_uid, 'ord', c.ord, 'kind', c.kind,
               'title', c.title, 'words', c.words, 'words_before', c.words_before, 'pages', c.pages,
               'price_credits', c.price_credits, 'access', x.access) order by c.ord), '[]')
      from public.chapters c join public._chapter_access(v_user, p_book, r.id) x on x.chapter_uid = c.chapter_uid
      where c.revision_id = r.id),
    'owns_book', v_owns,
    'is_free', public._is_free(p_book),
    'is_author', b.author_id = v_user,
    'price', v_price,
    'paid_credits', public._chapter_paid(v_user, p_book),
    'remaining', case when v_owns then 0 else public._remaining(v_user, p_book) end,
    'balance', public._balance(v_user),
    'plan', public._plan_state(v_user),
    'position', case when v_progress.user_id is null then null else jsonb_build_object(
      'revision_id', v_progress.revision_id, 'cfi', v_progress.cfi, 'chapter_uid', v_progress.chapter_uid,
      'para_id', v_progress.para_id, 'char_offset', v_progress.char_offset, 'percent', v_progress.percent,
      'max_percent', v_progress.max_percent, 'device_id', v_progress.device_id,
      'device_name', v_progress.device_name, 'updated_at', v_progress.updated_at,
      'finished_at', v_progress.finished_at) end,
    'annotations_cursor', (select max(updated_at) from public.annotations where user_id = v_user and book_id = p_book),
    'reader_settings', (select reader_settings from public.profiles where id = v_user),
    'server_time', now()
  );
end $function$;

CREATE OR REPLACE FUNCTION public.get_book_about(p_book uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_user uuid := public._uid();
  b public.books;
  r public.book_revisions;
begin
  -- Same visibility and revision as get_book_page.
  select * into b from public.books where id = p_book;
  if not found or (b.status not in ('live', 'scheduled')
                   and not (public._owns_book(v_user, p_book) and b.access_removed_at is null)) then
    return null;
  end if;
  select * into r from public.book_revisions where id = b.current_revision_id;
  if b.status = 'scheduled' then
    select * into r from public.book_revisions where book_id = p_book and status = 'scheduled'
    order by revision_no desc limit 1;
  end if;
  return jsonb_build_object(
    'title', b.title, 'description', b.description, 'genre', b.genres[1],
    'author', jsonb_build_object('id', b.author_id, 'name', coalesce(case when b.is_classic then b.original_author end, public._author_name(b.author_id))),
    'language', coalesce(r.language, r.meta ->> 'language'),
    'age', coalesce(r.age_rating, r.meta ->> 'age'),
    'publisher', r.publisher, 'isbn', r.isbn, 'published_at', r.published_at,
    'purchases', (select count(distinct user_id) from public.entitlements
                  where book_id = p_book and source in ('unlock_all', 'chapter', 'chapter_complete', 'gift')),
    'words', r.words, 'pages', r.pages,
    'is_free', public._is_free(p_book),
    'price', (select effective_price from public.book_effective where book_id = p_book),
    'chapters', (select count(*) from public.chapters where revision_id = r.id and kind = 'chapter'),
    'read_minutes', (round(coalesce(r.words, 0) / 230.0 / 5) * 5)::int,
    'file_bytes', r.file_bytes,
    'content_notes', coalesce(nullif(r.content_notes, '{}'),
                              array(select jsonb_array_elements_text(coalesce(r.meta -> 'content_notes', '[]')))),
    'no_explicit', r.no_explicit,
    'rating', (select jsonb_build_object('avg', s.avg, 'count', s.count)
               from public.book_rating_stats s where s.book_id = p_book)
  );
end $function$;

CREATE OR REPLACE FUNCTION public._room_book_card(p_book uuid)
 RETURNS jsonb
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
  select jsonb_build_object(
    'id', b.id, 'title', b.title, 'cover_key', (select v.cover_key from public.book_revisions v where v.id = b.current_revision_id), 'status', b.status,
    'author_name', coalesce(case when b.is_classic then b.original_author end, public._author_name(b.author_id)),
    'chapter_count', (select count(*)::int from public.chapters c
                      where c.revision_id = b.current_revision_id and c.kind = 'chapter'))
  from public.books b where b.id = p_book
$function$;

CREATE OR REPLACE FUNCTION public.get_library(p_shelf text, p_sort text DEFAULT 'last_opened'::text, p_after jsonb DEFAULT NULL::jsonb, p_limit integer DEFAULT 24)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_user uuid := public._uid();
  v_sort text := coalesce(p_sort, 'last_opened');
  v_limit integer := least(greatest(coalesce(p_limit, 24), 1), 60);
  v_desc boolean;
  v_items jsonb;
  v_next jsonb;
  v_counts jsonb;
begin
  if v_user is null then perform public._raise('signed_out'); end if;
  if p_shelf not in ('reading', 'saved', 'finished') then perform public._raise('bad_shelf'); end if;
  if v_sort not in ('last_opened', 'title', 'progress') then perform public._raise('bad_sort'); end if;
  v_desc := v_sort <> 'title';

  with lib as (
  select li.book_id,
    case
      when v_sort = 'title' then lower(b.title)
      when v_sort = 'progress' then lpad((round(li.percent * 100))::bigint::text, 6, '0')
      when p_shelf = 'finished' then to_char(li.finished_at at time zone 'UTC', 'YYYYMMDDHH24MISSUS')
      when p_shelf = 'saved' then to_char(coalesce(li.last_opened_at, li.saved_at, e.created_at, b.created_at)
                                            at time zone 'UTC', 'YYYYMMDDHH24MISSUS')
      else to_char(li.last_opened_at at time zone 'UTC', 'YYYYMMDDHH24MISSUS')
    end as k,
    jsonb_build_object(
      'book_id', b.id,
      'title', b.title,
      'author_name', coalesce(case when b.is_classic then b.original_author end, public._author_name(b.author_id)),
      'cover_key', r.cover_key,
      'percent', li.percent,
      'max_percent', li.max_percent,
      'chapter_uid', li.chapter_uid,
      'chapter_ord', (select count(*) from public.chapters c2
                      where c2.revision_id = r.id
                        and c2.ord <= (select c1.ord from public.chapters c1
                                       where c1.revision_id = r.id and c1.chapter_uid = li.chapter_uid)),
      'chapters_total', (select count(*) from public.chapters c3 where c3.revision_id = r.id),
      'pages', r.pages,
      'last_opened_at', li.last_opened_at,
      'finished_at', li.finished_at,
      'owns_book', li.owns_book or (b.status = 'live' and public._is_free(b.id)),
      'is_free', public._is_free(b.id),
      'paid_credits', paid.v,
      'price_credits', ef.effective_price,
      'remaining_credits', case when li.owns_book then 0 else public._remaining(v_user, b.id) end,
      'preview_percent', ef.effective_preview_percent,
      'preview_ended', not public._is_free(b.id) and not li.owns_book and paid.v = 0 and li.opened
                       and li.max_percent >= ef.effective_preview_percent - 0.05,
      'coming_soon_at', case when b.status = 'scheduled' then
                          (select min(s.schedule_at) from public.book_revisions s
                           where s.book_id = b.id and s.status = 'scheduled') end,
      'gift_from_name', gp.full_name,
      'my_stars', li.my_stars,
      'words_left', greatest(round(coalesce(r.words, 0) * (1 - li.percent / 100.0)), 0)::int,
      'unpublished', b.status not in ('live', 'scheduled'),
      'shelves', jsonb_build_object('reading', li.reading, 'finished', li.finished,
        'saved', (li.saved_row or (li.owns_book and not li.opened and not li.hidden)))) as item,
    li.reading,
    (li.saved_row or (li.owns_book and not li.opened and not li.hidden)) as saved,
    li.finished
  from public.library_items li
  join public.books b on b.id = li.book_id
  join public.profiles ap on ap.id = b.author_id
  left join public.book_revisions r on r.id = coalesce(b.current_revision_id, li.revision_id)
  left join public.book_effective ef on ef.book_id = b.id
  left join public.profiles gp on gp.id = li.gift_from_id
  left join lateral (select e.created_at from public.entitlements e
                     where e.user_id = v_user and e.book_id = b.id and e.scope = 'book'
                       and e.revoked_at is null limit 1) e on true
  cross join lateral (select public._chapter_paid(v_user, b.id) as v) paid
  -- An unpublished book stays only for readers who kept access (owned or started); never as a bare save.
  where b.status in ('live', 'scheduled') or li.owns_book or li.opened
  ), page as (
    select l.* from lib l
    where case p_shelf when 'reading' then l.reading when 'saved' then l.saved else l.finished end
      and l.k is not null
      and (p_after is null
           or (v_desc and (l.k, l.book_id) < (p_after->>'k', (p_after->>'id')::uuid))
           or (not v_desc and (l.k, l.book_id) > (p_after->>'k', (p_after->>'id')::uuid)))
    order by
      case when v_desc then l.k end desc, case when v_desc then l.book_id end desc,
      case when not v_desc then l.k end asc, case when not v_desc then l.book_id end asc
    limit v_limit + 1
  ), numbered as (
    select p.*, row_number() over (
      order by case when v_desc then p.k end desc, case when v_desc then p.book_id end desc,
               case when not v_desc then p.k end asc, case when not v_desc then p.book_id end asc) as n
    from page p
  )
  select
    (select coalesce(jsonb_agg(x.item order by x.n), '[]') from numbered x where x.n <= v_limit),
    (select jsonb_build_object('k', x.k, 'id', x.book_id) from numbered x
     where x.n = v_limit and exists (select 1 from numbered y where y.n = v_limit + 1)),
    (select jsonb_build_object(
       'reading', count(*) filter (where l.reading),
       'saved', count(*) filter (where l.saved),
       'finished', count(*) filter (where l.finished)) from lib l)
  into v_items, v_next, v_counts;

  return jsonb_build_object('items', v_items, 'counts', v_counts, 'next', v_next);
end $function$;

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
        'book_id', b.id, 'title', b.title, 'author', coalesce(case when b.is_classic then b.original_author end, public._author_name(b.author_id)), 'latest', pg.latest,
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
end $function$;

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
        select b.id, b.title, coalesce(case when b.is_classic then b.original_author end, public._author_name(b.author_id)) as author, r.cover_key,
          (select count(*) from public.entitlements e where e.book_id = b.id) as reads
        from public.books b join public.profiles p on p.id = b.author_id
        left join public.book_revisions r on r.id = b.current_revision_id
        where b.status = 'live' and (picked is null or b.genres && picked)
        order by reads desc, b.title
        limit 3
      ) x), '[]'::jsonb)
  );
end $function$;

CREATE OR REPLACE FUNCTION public._section_items(h home_sections, p_uid uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_max int := coalesce((h.config ->> 'max_items')::int, 10);
  v jsonb;
begin
  if h.key = 'trending' then
    select coalesce(jsonb_agg(public._book_json(c) order by s.position), '[]') into v
    from public.shelf_items s join public.catalog_books c on c.id = s.item_id
    where s.section_id = h.id and s.item_type = 'book' and not s.excluded;
  elsif h.key = 'authors' then
    -- Staff picks first, in their order; then authors with a live book, most books first. An excluded
    -- author never shows, nor does the house account or someone the reader blocked.
    select coalesce(jsonb_agg(jsonb_build_object('id', x.id, 'name', x.name, 'avatar_url', x.avatar_url)
      order by x.pick nulls last, x.books desc, x.name), '[]') into v
    from (
      select p.id, public._author_name(p.id) as name, p.avatar_url, s.position as pick, coalesce(k.books, 0) as books
      from public.profiles p
      left join public.shelf_items s on s.section_id = h.id and s.item_type = 'author' and s.item_id = p.id
      left join (select c.author_id, count(*) as books from public.catalog_books c group by c.author_id) k
        on k.author_id = p.id
      where (s.item_id is not null or k.books > 0)
        and not coalesce(s.excluded, false)
        and p.deleted_at is null
        and p.id is distinct from public._house_author()
        and not public.has_blocked(p_uid, p.id)
        and public._author_state(p.id) <> 'suspended'
      order by s.position nulls last, k.books desc nulls last, name
      limit v_max
    ) x;
  elsif h.key = 'new_arrivals' then
    -- Pinned books first (in pin order), then the newest of the last 30 days.
    select coalesce(jsonb_agg(n.j order by n.pin_pos nulls last, n.published_at desc), '[]') into v
    from (
      select public._book_json(c) as j, s.position as pin_pos, c.published_at
      from public.catalog_books c
      left join public.shelf_items s on s.section_id = h.id and s.item_type = 'book' and s.item_id = c.id
      where coalesce(s.excluded, false) = false
        and (s.pinned or c.published_at > now() - interval '30 days')
      order by s.position nulls last, c.published_at desc
      limit v_max
    ) n;
  elsif h.key = 'top10' then
    v := public.get_top10();
  elsif h.key = 'recommended' then
    select coalesce(jsonb_agg(public._book_json(c) order by k.ord), '[]') into v
    from unnest(public.get_recommendations()) with ordinality k(id, ord)
    join public.catalog_books c on c.id = k.id
    where k.ord <= v_max;
  elsif h.key = 'coming_soon' then
    select coalesce(jsonb_agg(jsonb_build_object('id', b.id, 'title', b.title, 'author_name', coalesce(case when b.is_classic then b.original_author end, public._author_name(b.author_id)),
      'teaser', e.teaser, 'release_at', e.release_at, 'cover_key', r.cover_key) order by e.release_at), '[]') into v
    from public.coming_soon_entries e
    join public.books b on b.id = e.book_id and b.status = 'scheduled'
    join public.profiles p on p.id = b.author_id
    left join public.book_revisions r on r.book_id = b.id and r.status = 'scheduled'
    where e.release_at is null or e.release_at > now();
  elsif h.key = 'genres' then
    select coalesce(jsonb_agg(jsonb_build_object('id', g.id, 'name', g.name, 'slug', g.slug,
      'book_count', g.book_count) order by g.position), '[]') into v
    from public.genre_book_counts g where g.visible;
  elsif h.key = 'following' then
    -- Newest first; staff exclusions in shelf_items apply as on the other automatic sections.
    select coalesce(jsonb_agg(f.j order by f.published_at desc, f.id), '[]') into v
    from (
      select public._book_json(c) as j, c.published_at, c.id
      from public.follows fo
      join public.catalog_books c on c.author_id = fo.followee_id
      where fo.follower_id = p_uid
        and not exists (select 1 from public.shelf_items s where s.section_id = h.id and s.item_type = 'book'
                          and s.item_id = c.id and s.excluded)
      order by c.published_at desc, c.id
      limit v_max
    ) f;
  elsif h.key = 'classics' then
    select coalesce(jsonb_agg(k.j order by k.published_at desc, k.id), '[]') into v
    from (
      select public._book_json(c) as j, c.published_at, c.id
      from public.catalog_books c join public.books b on b.id = c.id
      where b.is_classic
        and not exists (select 1 from public.shelf_items s where s.section_id = h.id and s.item_type = 'book'
                          and s.item_id = c.id and s.excluded)
      order by c.published_at desc, c.id
      limit v_max
    ) k;
  end if;
  return coalesce(v, '[]');
end $function$;

CREATE OR REPLACE FUNCTION public._search_authors(p_q text)
 RETURNS TABLE(id uuid, name text, avatar_url text, books integer, score integer)
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
  with m as (
    select p.id, n.name, p.avatar_url,
      public._match(p_q, n.name, (select typo_distance from public.search_settings limit 1)) as score
    from public.profiles p
    cross join lateral (select public._author_name(p.id) as name) n
    where (select include_authors from public.search_settings limit 1)
      and p.is_author and p.deleted_at is null
      and p.id is distinct from public._house_author()
  )
  select m.id, m.name, m.avatar_url,
    (select count(*)::int from public.catalog_books c where c.author_id = m.id), m.score
  from m
  where m.score > 0 and public._author_state(m.id) = 'active'
    and not public.has_blocked(auth.uid(), m.id) and not public.has_blocked(m.id, auth.uid())
$function$;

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
      select jsonb_build_object('id', b.id, 'title', b.title, 'price', case when public._is_free(b.id) then 0 else r.price_credits end, 'cover_key', r.cover_key)
      from public.books b
      left join public.book_revisions r on r.id = b.current_revision_id
      where b.status = 'live'
      order by (select count(*) from public.entitlements e
                where e.book_id = b.id and e.created_at > now() - interval '7 days') desc,
               (select count(*) from public.entitlements e where e.book_id = b.id) desc,
               b.title
      limit 1),
    'author', (
      select jsonb_build_object('id', p.id, 'name', public._author_name(p.id), 'genre', a.genre, 'books', a.books)
      from (
        select b.author_id, count(*) as books, min(b.genres[1]) as genre,
          sum((select count(*) from public.entitlements e where e.book_id = b.id)) as reads
        from public.books b where b.status = 'live'
        group by b.author_id
      ) a join public.profiles p on p.id = a.author_id
      where p.id <> uid and p.deleted_at is null and p.id is distinct from public._house_author()
      order by a.reads desc, a.books desc, public._author_name(p.id)
      limit 1)
  );
end $function$;

CREATE OR REPLACE FUNCTION public.get_search_home()
 RETURNS jsonb
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
  select jsonb_build_object(
    'trending', coalesce((select jsonb_agg(jsonb_build_object('query', t.query_norm, 'searchers', t.n,
        'book_id', tt.book_id, 'author_id', tt.author_id) order by t.n desc, t.query_norm) from (
      select e.query_norm, count(distinct e.user_id)::int as n
      from public.search_events e
      where e.created_at > now() - interval '7 days' and e.result_count > 0 and e.user_id is not null
        and not exists (select 1 from public.banned_tags bt
          where cardinality(public.norm_words(bt.word)) > 0
            and strpos(' ' || array_to_string(public.norm_words(e.query_norm), ' ') || ' ',
                       ' ' || array_to_string(public.norm_words(bt.word), ' ') || ' ') > 0)
      group by e.query_norm
      having count(distinct e.user_id) >= 20
      order by count(distinct e.user_id) desc, e.query_norm limit 5) t
      cross join lateral public._trending_target(t.query_norm) tt), '[]'),
    'genres', coalesce((select jsonb_agg(jsonb_build_object('id', g.id, 'name', g.name, 'slug', g.slug,
        'book_count', g.book_count) order by g.position) from (
      select * from public.genre_book_counts where visible order by position limit 6) g), '[]'),
    'authors', coalesce((select jsonb_agg(jsonb_build_object('id', a.id, 'name', a.name,
        'avatar_url', a.avatar_url) order by a.ord) from (
      select p.id, public._author_name(p.id) as name, p.avatar_url, s.position as ord
      from public.shelf_items s join public.home_sections h on h.id = s.section_id and h.key = 'authors'
      join public.profiles p on p.id = s.item_id
      where s.item_type = 'author' and not s.excluded
      order by s.position limit 6) a), '[]'))
  where public._uid() is not null
$function$;

CREATE OR REPLACE FUNCTION public.get_credits_screen(p_limit integer DEFAULT 50, p_before timestamp with time zone DEFAULT NULL::timestamp with time zone)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_user uuid := public._uid();
  v_lines jsonb;
begin
  with rows as (
    select l.*, b.title as book_title from public.credit_ledger l
    left join public.books b on b.id = l.book_id
    where l.user_id = v_user
  ), chapters as (
    select 'book_chapters' as kind, r.book_id::text as key, max(r.created_at) as at, sum(r.delta)::int as delta,
           max(r.book_title) as title,
           jsonb_build_object('book_id', r.book_id,
             'paid', -sum(r.delta)::int,
             'price', (select e.effective_price from public.book_effective e where e.book_id = r.book_id),
             'items', jsonb_agg(jsonb_build_object('id', r.id, 'reason', r.reason, 'delta', r.delta,
                        'at', r.created_at, 'chapter_uid', r.chapter_uid,
                        'chapter', (select c.title from public.chapters c
                                    join public.books bb on bb.current_revision_id = c.revision_id
                                    where bb.id = r.book_id and c.chapter_uid = r.chapter_uid))
                      order by r.created_at desc)) as detail
    from rows r where r.reason in ('chapter', 'undo') and r.book_id is not null and r.chapter_uid is not null
    group by r.book_id
  ), actions as (
    select r.reason::text as kind, r.txn_id::text || ':' || r.reason as key, max(r.created_at) as at,
           sum(r.delta)::int as delta, max(r.book_title) as title,
           jsonb_strip_nulls(jsonb_build_object('book_id', max(r.book_id::text), 'note', max(r.note),
             'ref_id', max(r.ref_id), 'counterparty', (select public._author_name(p.id) from public.profiles p
                                                       where p.id = (array_agg(r.counterparty_user_id))[1]))) as detail
    from rows r where not (r.reason in ('chapter', 'undo') and r.book_id is not null and r.chapter_uid is not null)
    group by r.txn_id, r.reason
  ), lines as (
    select * from chapters union all select * from actions
  )
  select coalesce(jsonb_agg(jsonb_build_object('kind', kind, 'key', key, 'at', at, 'delta', delta,
           'title', title, 'detail', detail) order by at desc), '[]')
  into v_lines
  from (select * from lines where delta <> 0 and (p_before is null or at < p_before)
        order by at desc limit least(greatest(p_limit, 1), 200)) x;

  return jsonb_build_object(
    'balance', public.my_credit_balance(),
    'plan', public._plan_state(v_user),
    'history', v_lines,
    'topups', public.get_plans() -> 'topups',
    'tip_presets', coalesce(public._config('tip_presets'), '[5, 10, 20]'),
    'message_cost', coalesce(public._config('author_message_cost_credits'), '1'),
    'gift_min', coalesce(public._config('gift_min_credits'), '2'));
end $function$;
