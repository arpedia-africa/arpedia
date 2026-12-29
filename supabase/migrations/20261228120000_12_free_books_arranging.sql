-- Free books, original author names, arranging a live book's chapters, and findable authors
-- (owner request, 28 Dec 2026).
--
--   * Free books. A classic is always free; an author (or a Publisher) can make any other book free.
--     "Free" means any signed-in reader: no plan, no credits, no entitlement row. Every chapter reads
--     as `unlocked`, so the Worker releases its key and nothing is sealed again. No credit_ledger row
--     is ever written for a free book, so its author earns nothing from it. The computed price stays
--     on the revision, so a book turned back to paid has its old price; readers who paid keep what
--     they unlocked.
--   * Original author. A classic shows the name of the person who wrote it instead of "Arpedia".
--   * One Publisher may upload, arrange and publish a classic alone. Other books keep the rule that
--     whoever wrote or uploaded a book can't publish it.
--   * open_arrangement: chapter changes to a live book are a new revision made from the live text. It
--     goes through review like any update; readers keep the live one meanwhile.
--   * Search finds authors who have no live book yet, and Home fills "Arpedia authors" by itself.
--
-- The functions replaced below are their current definitions with only the lines about these changes
-- altered.

alter table public.books
  add column is_free boolean not null default false,
  add column original_author text check (char_length(original_author) between 1 and 120);
-- Chapters of the live book put in another order, renamed, joined, split or removed.
alter table public.book_revisions add column arrangement boolean not null default false;

create function public._is_free(p_book uuid) returns boolean
language sql stable security definer set search_path = '' as $$
  select coalesce((select is_free or is_classic from public.books where id = p_book), false)
$$;
revoke all on function public._is_free(uuid) from public, anon, authenticated;

-- ─── Views ──────────────────────────────────────────────────────────────────
create or replace view public.book_effective with (security_invoker) as
  select b.id as book_id, b.current_revision_id as revision_id,
         case when b.is_free or b.is_classic then 0
              else coalesce(b.price_override_credits, r.price_credits) end as effective_price,
         coalesce(r.live_preview_percent, r.preview_percent, 10) as effective_preview_percent
  from public.books b
  left join public.book_revisions r on r.id = b.current_revision_id;

-- price_credits stays the computed price here: the length filter (short, medium, long) is built on it.
create or replace view public.catalog_books with (security_barrier) as
  select b.id, b.title, b.subtitle, b.author_id,
    coalesce(case when b.is_classic then b.original_author end, p.full_name) as author_name,
    p.avatar_url as author_avatar,
    coalesce(b.genres[1], '') as genre, b.genres, r.words, r.pages, r.price_credits, r.cover_key,
    coalesce(r.published_at, b.created_at) as published_at,
    public.norm_query(b.title) as title_norm,
    public.norm_query(coalesce(case when b.is_classic then b.original_author end, p.full_name)) as author_norm,
    b.is_free or b.is_classic as is_free
  from public.books b
  join public.book_revisions r on r.id = b.current_revision_id
  join public.profiles p on p.id = b.author_id
  where b.status = 'live' and r.price_credits is not null and b.claim_hold_at is null;

create or replace view public.search_catalog with (security_barrier) as
  select c.id, c.title, c.subtitle, c.author_id, c.author_name, c.author_avatar, c.genre, c.genres, c.words,
    c.pages, c.price_credits, c.cover_key, c.published_at, c.title_norm, c.author_norm,
    false as coming_soon, c.is_free
  from public.catalog_books c
  union all
  select b.id, b.title, b.subtitle, b.author_id,
    coalesce(case when b.is_classic then b.original_author end, p.full_name), p.avatar_url,
    coalesce(b.genres[1], ''), b.genres, r.words, r.pages, r.price_credits, r.cover_key,
    coalesce(r.schedule_at, b.created_at), public.norm_query(b.title),
    public.norm_query(coalesce(case when b.is_classic then b.original_author end, p.full_name)), true,
    b.is_free or b.is_classic
  from public.books b
  join public.profiles p on p.id = b.author_id
  join lateral (select * from public.book_revisions x
                where x.book_id = b.id and x.status = 'scheduled'
                order by x.created_at desc limit 1) r on true
  where b.status = 'scheduled' and b.claim_hold_at is null
    and exists (select 1 from public.search_settings s where s.show_unreleased);

create or replace function public._book_json(c public.catalog_books) returns jsonb
language sql stable set search_path = '' as $$
  select jsonb_build_object('id', c.id, 'title', c.title, 'author_id', c.author_id,
    'author_name', c.author_name, 'genre', c.genre, 'words', c.words, 'pages', c.pages,
    'price_credits', case when c.is_free then 0 else c.price_credits end, 'is_free', c.is_free,
    'cover_key', c.cover_key, 'published_at', c.published_at)
$$;
create or replace function public._book_json(c public.search_catalog) returns jsonb
language sql stable set search_path = '' as $$
  select jsonb_build_object('id', c.id, 'title', c.title, 'author_id', c.author_id,
    'author_name', c.author_name, 'genre', c.genre, 'words', c.words, 'pages', c.pages,
    'price_credits', case when c.is_free then 0 else c.price_credits end, 'is_free', c.is_free,
    'cover_key', c.cover_key, 'published_at', c.published_at, 'coming_soon', c.coming_soon)
$$;

-- ─── Search: authors with no live book too ──────────────────────────────────
create or replace function public._search_authors(p_q text)
returns table (id uuid, name text, avatar_url text, books int, score int)
language sql stable security definer set search_path = '' as $$
  with m as (
    select p.id, p.full_name, p.avatar_url,
      public._match(p_q, p.full_name, (select typo_distance from public.search_settings limit 1)) as score
    from public.profiles p
    where (select include_authors from public.search_settings limit 1)
      and p.is_author and p.deleted_at is null
      and p.id is distinct from public._house_author()
  )
  select m.id, m.full_name, m.avatar_url,
    (select count(*)::int from public.catalog_books c where c.author_id = m.id), m.score
  from m
  where m.score > 0 and public._author_state(m.id) = 'active'
    and not public.has_blocked(auth.uid(), m.id) and not public.has_blocked(m.id, auth.uid())
$$;

-- ─── Readers keep what they paid for, and their place ───────────────────────
-- After an arrangement is published. Whoever paid for a chapter also gets every chapter its paragraphs
-- are in now (the second half of a split chapter, the chapter one was joined to); highlights and places
-- name the chapter their paragraph is in.
create function public._after_arrangement(p_book uuid, p_old uuid, p_new uuid) returns void
language plpgsql security definer set search_path = '' as $$
begin
  insert into public.entitlements (user_id, book_id, scope, chapter_uid, source)
  select distinct e.user_id, p_book, 'chapter'::public.entitlement_scope, n.chapter_uid,
    'chapter'::public.entitlement_source
  from public.entitlements e
  join public.paragraph_anchors o on o.revision_id = p_old and o.chapter_uid = e.chapter_uid
  join public.paragraph_anchors n on n.revision_id = p_new and n.para_id = o.para_id
                                 and n.chapter_uid <> o.chapter_uid
  where e.book_id = p_book and e.scope = 'chapter' and e.revoked_at is null
  on conflict (user_id, book_id, chapter_uid) where scope = 'chapter' and revoked_at is null do nothing;

  update public.annotations a set chapter_uid = n.chapter_uid
  from public.paragraph_anchors n
  where a.book_id = p_book and n.revision_id = p_new and n.para_id = a.start_para_id
    and a.chapter_uid is distinct from n.chapter_uid;
  update public.reading_progress p set chapter_uid = n.chapter_uid
  from public.paragraph_anchors n
  where p.book_id = p_book and n.revision_id = p_new and n.para_id = p.para_id
    and p.chapter_uid is distinct from n.chapter_uid;
end $$;
revoke all on function public._after_arrangement(uuid, uuid, uuid) from public, anon, authenticated;

-- ─── Current definitions with the changes above ─────────────────────────────
CREATE OR REPLACE FUNCTION public._chapter_access(p_user uuid, p_book uuid, p_rev uuid)
 RETURNS TABLE(chapter_uid uuid, ord integer, access text)
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
  select c.chapter_uid, c.ord,
    case
      when c.ord <= r.free_through_ord or c.price_credits = 0 then 'open'
      when b.is_free or b.is_classic or b.author_id = p_user or public._owns_book(p_user, p_book) then 'unlocked'
      when exists (select 1 from public.entitlements e
                   where e.user_id = p_user and e.book_id = p_book and e.scope = 'chapter'
                     and e.chapter_uid = c.chapter_uid and e.revoked_at is null) then 'unlocked'
      when c.chapter_uid = r.preview_cut_chapter_uid then 'partial'
      else 'locked'
    end
  from public.chapters c
  join public.book_revisions r on r.id = c.revision_id
  join public.books b on b.id = r.book_id
  where c.revision_id = p_rev and b.id = p_book
$function$
;

CREATE OR REPLACE FUNCTION public.entitled_chapters(p_book uuid, p_revision uuid DEFAULT NULL::uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_user uuid := public._uid();
  r public.book_revisions;
begin
  r := public._readable_revision(v_user, p_book);
  -- The revision the reader holds a licence for stays readable until they reopen (rule: Server).
  if p_revision is not null and p_revision <> r.id then
    if not exists (select 1 from public.offline_licenses
                   where user_id = v_user and book_id = p_book and revision_id = p_revision) then
      perform public._raise('stale_revision');
    end if;
    select * into r from public.book_revisions where id = p_revision;
  end if;
  return jsonb_build_object('revision_id', r.id,
    'all', public._is_free(p_book) or public._owns_book(v_user, p_book) or (select author_id from public.books where id = p_book) = v_user,
    'chapter_uids', (select coalesce(jsonb_agg(x.chapter_uid order by x.ord), '[]')
                     from public._chapter_access(v_user, p_book, r.id) x where x.access in ('open', 'unlocked')),
    'partial_uids', (select coalesce(jsonb_agg(x.chapter_uid order by x.ord), '[]')
                     from public._chapter_access(v_user, p_book, r.id) x where x.access = 'partial'));
end $function$
;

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
                                   'name', coalesce(case when b.is_classic then b.original_author end, (select full_name from public.profiles where id = b.author_id)))),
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
end $function$
;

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
      'author', jsonb_build_object('id', b.author_id, 'name', coalesce(case when b.is_classic then b.original_author end, (select full_name from public.profiles where id = b.author_id)))),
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
end $function$
;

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
    'author', jsonb_build_object('id', b.author_id, 'name', coalesce(case when b.is_classic then b.original_author end, (select full_name from public.profiles where id = b.author_id))),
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
end $function$
;

CREATE OR REPLACE FUNCTION public._book_card(p_book uuid)
 RETURNS jsonb
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
  select jsonb_build_object('id', b.id, 'title', b.title, 'author', coalesce(case when b.is_classic then b.original_author end, p.full_name), 'author_id', b.author_id,
    'genre', b.genres[1], 'cover_key', r.cover_key)
  from public.books b
  join public.profiles p on p.id = b.author_id
  left join public.book_revisions r on r.id = b.current_revision_id
  where b.id = p_book
$function$
;

CREATE OR REPLACE FUNCTION public._room_book_card(p_book uuid)
 RETURNS jsonb
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
  select jsonb_build_object(
    'id', b.id, 'title', b.title, 'cover_key', (select v.cover_key from public.book_revisions v where v.id = b.current_revision_id), 'status', b.status,
    'author_name', coalesce(case when b.is_classic then b.original_author end, (select p.full_name from public.profiles p where p.id = b.author_id)),
    'chapter_count', (select count(*)::int from public.chapters c
                      where c.revision_id = b.current_revision_id and c.kind = 'chapter'))
  from public.books b where b.id = p_book
$function$
;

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
        'book_id', b.id, 'title', b.title, 'author', coalesce(case when b.is_classic then b.original_author end, ap.full_name), 'latest', pg.latest,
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
        select b.id, b.title, coalesce(case when b.is_classic then b.original_author end, p.full_name) as author, r.cover_key,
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
      select jsonb_build_object('id', p.id, 'name', p.full_name, 'genre', a.genre, 'books', a.books)
      from (
        select b.author_id, count(*) as books, min(b.genres[1]) as genre,
          sum((select count(*) from public.entitlements e where e.book_id = b.id)) as reads
        from public.books b where b.status = 'live'
        group by b.author_id
      ) a join public.profiles p on p.id = a.author_id
      where p.id <> uid and p.deleted_at is null and p.id is distinct from public._house_author()
      order by a.reads desc, a.books desc, p.full_name
      limit 1)
  );
end $function$
;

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
      'author_name', coalesce(case when b.is_classic then b.original_author end, ap.full_name),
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
end $function$
;

CREATE OR REPLACE FUNCTION public.unlock_book(p_book uuid, p_expected_price integer, p_key text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_user uuid := public._uid();
  v_book public.books;
  v_price int;
  v_remaining int;
  v_spend jsonb;
  v_ent uuid;
  v_prior public.credit_ledger;
begin
  perform pg_advisory_xact_lock(hashtext(v_user::text));

  -- Same key again: the original result, nothing new.
  select * into v_prior from public.credit_ledger where idempotency_key = 'u:' || v_user || ':' || p_key;
  if found then
    select id into v_ent from public.entitlements
    where user_id = v_user and book_id = v_prior.book_id and scope = 'book' and revoked_at is null;
    return jsonb_build_object('ledger_id', v_prior.id,
      'spent', -(select sum(delta) from public.credit_ledger where txn_id = v_prior.txn_id),
      'balance', public._balance(v_user), 'entitlement_id', v_ent, 'status', 'unlocked');
  end if;

  v_book := public._buyable_book(p_book);
  -- Authors never pay themselves (credits spent would turn into their own earnings).
  if v_book.author_id = v_user then
    perform public._raise('own_book');
  end if;
  -- A free book has nothing to pay for: no charge, no entitlement.
  if public._is_free(p_book) then
    return jsonb_build_object('ledger_id', null, 'spent', 0, 'balance', public._balance(v_user),
      'entitlement_id', null, 'status', 'already_unlocked');
  end if;
  if public._owns_book(v_user, p_book) then
    select id into v_ent from public.entitlements
    where user_id = v_user and book_id = p_book and scope = 'book' and revoked_at is null;
    return jsonb_build_object('ledger_id', null, 'spent', 0, 'balance', public._balance(v_user),
      'entitlement_id', v_ent, 'status', 'already_unlocked');
  end if;

  select effective_price into v_price from public.book_effective where book_id = p_book;
  if p_expected_price is distinct from v_price then
    perform public._raise('price_changed',
      jsonb_build_object('price', v_price, 'remaining', public._remaining(v_user, p_book)));
  end if;
  perform public._check_spend_rate(v_user);

  v_remaining := public._remaining(v_user, p_book);
  if v_remaining > 0 then
    v_spend := public.spend_credits(v_user, v_remaining, 'unlock_all', p_book, null, v_book.author_id, p_key,
      jsonb_build_object('price', v_price, 'mode', case when v_remaining < v_price then 'rest' else 'upfront' end));
  end if;

  insert into public.entitlements (user_id, book_id, scope, source, ledger_id)
  values (v_user, p_book, 'book',
          (case when v_remaining > 0 then 'unlock_all' else 'chapter_complete' end)::public.entitlement_source,
          (v_spend ->> 'ledger_id')::bigint)
  returning id into v_ent;

  return jsonb_build_object('ledger_id', (v_spend ->> 'ledger_id')::bigint, 'spent', v_remaining,
    'balance', public._balance(v_user), 'entitlement_id', v_ent, 'status', 'unlocked');
end $function$
;

CREATE OR REPLACE FUNCTION public._unlock_chapter_base(p_book uuid, p_chapter_uid uuid, p_source text, p_key text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_user uuid := public._uid();
  v_book public.books;
  r public.book_revisions;
  c public.chapters;
  v_prior public.credit_ledger;
  v_price int;
  v_cap int;
  v_charge int;
  v_spend jsonb;
  v_ledger bigint;
  v_completed boolean := false;
begin
  if p_source is null or p_source not in ('tap', 'auto') then
    perform public._raise('bad_source');
  end if;
  if p_key is null or length(p_key) < 8 or length(p_key) > 100 then
    perform public._raise('bad_key');
  end if;
  perform pg_advisory_xact_lock(hashtext(v_user::text));

  -- Same key again: the first result, nothing new.
  select * into v_prior from public.credit_ledger where idempotency_key = 'u:' || v_user || ':' || p_key;
  if found then
    if v_prior.reason <> 'chapter' or v_prior.book_id is distinct from p_book
       or v_prior.chapter_uid is distinct from p_chapter_uid then
      perform public._raise('key_reused');
    end if;
    return jsonb_build_object('status', 'ok', 'ledger_id', v_prior.id,
      'spent', -(select sum(delta) from public.credit_ledger where txn_id = v_prior.txn_id),
      'balance', public._balance(v_user), 'undo_until', v_prior.created_at + interval '10 minutes',
      'book_completed', exists (select 1 from public.entitlements where user_id = v_user and book_id = p_book
                                  and scope = 'book' and source = 'chapter_complete' and revoked_at is null),
      'replayed', true);
  end if;

  v_book := public._buyable_book(p_book);
  if v_book.author_id = v_user then
    perform public._raise('own_book');
  end if;
  if public._is_free(p_book) then
    return jsonb_build_object('status', 'already_unlocked', 'ledger_id', null, 'spent', 0,
      'balance', public._balance(v_user), 'undo_until', null, 'book_completed', false);
  end if;
  select * into r from public.book_revisions where id = v_book.current_revision_id;
  select * into c from public.chapters where revision_id = r.id and chapter_uid = p_chapter_uid;
  if not found then
    perform public._raise('not_found');
  end if;
  if c.ord <= r.free_through_ord or c.price_credits = 0 then
    perform public._raise('not_chargeable');
  end if;

  if public._owns_book(v_user, p_book) or exists (
       select 1 from public.entitlements where user_id = v_user and book_id = p_book and scope = 'chapter'
         and chapter_uid = p_chapter_uid and revoked_at is null) then
    return jsonb_build_object('status', 'already_unlocked', 'ledger_id', null, 'spent', 0,
      'balance', public._balance(v_user), 'undo_until', null, 'book_completed', false);
  end if;

  if p_source = 'auto' and coalesce((select (reader_settings ->> 'auto_unlock')::boolean
                                     from public.profiles where id = v_user), true) is not true then
    perform public._raise('auto_off');
  end if;
  -- 30 chapter charges a minute per reader.
  if (select count(*) from public.credit_ledger
      where user_id = v_user and reason = 'chapter' and idempotency_key not like '%#%'
        and created_at > now() - interval '1 minute') >= 30 then
    perform public._raise('rate_limited');
  end if;

  -- The price the reader started with stays their cap (flow 03 rule; flow 11 revisions).
  select effective_price into v_price from public.book_effective where book_id = p_book;
  insert into public.paygo_accounts (user_id, book_id, snapshot_price) values (v_user, p_book, v_price)
  on conflict do nothing;
  select least(pa.snapshot_price, v_price) into v_cap
  from public.paygo_accounts pa where pa.user_id = v_user and pa.book_id = p_book;
  v_charge := least(c.price_credits, greatest(v_cap - public._chapter_paid(v_user, p_book), 0));

  if v_charge > 0 then
    v_spend := public.spend_credits(v_user, v_charge, 'chapter', p_book, p_chapter_uid, v_book.author_id, p_key,
      jsonb_build_object('chapter_ord', c.ord, 'source', p_source, 'price', c.price_credits));
    v_ledger := (v_spend ->> 'ledger_id')::bigint;
  end if;

  insert into public.entitlements (user_id, book_id, scope, chapter_uid, source, ledger_id)
  values (v_user, p_book, 'chapter', p_chapter_uid, 'chapter', v_ledger);

  -- Paid the whole capped price: the book is theirs (the whole book becomes downloadable).
  if public._chapter_paid(v_user, p_book) >= v_cap then
    insert into public.entitlements (user_id, book_id, scope, source)
    values (v_user, p_book, 'book', 'chapter_complete');
    v_completed := true;
  end if;

  return jsonb_build_object('status', 'ok', 'ledger_id', v_ledger, 'spent', v_charge,
    'balance', public._balance(v_user),
    'undo_until', case when v_ledger is not null then now() + interval '10 minutes' end,
    'book_completed', v_completed, 'replayed', false);
end $function$
;

CREATE OR REPLACE FUNCTION public.gift_book(p_book uuid, p_recipient uuid, p_message text, p_expected_price integer, p_key text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_user uuid := public._uid();
  v_book public.books;
  v_price int;
  v_spend jsonb;
  v_gift uuid;
  v_prior public.credit_ledger;
begin
  perform pg_advisory_xact_lock(hashtext(v_user::text));
  select * into v_prior from public.credit_ledger where idempotency_key = 'u:' || v_user || ':' || p_key;
  if found then
    select id into v_gift from public.gifts where ledger_id = v_prior.id;
    return jsonb_build_object('ledger_id', v_prior.id, 'gift_id', v_gift,
      'spent', -(select sum(delta) from public.credit_ledger where txn_id = v_prior.txn_id),
      'balance', public._balance(v_user), 'status', 'sent');
  end if;

  v_book := public._buyable_book(p_book);
  if v_book.author_id = v_user then
    perform public._raise('own_book');
  end if;
  if public._is_free(p_book) then
    perform public._raise('book_is_free');
  end if;
  -- Gifts on, and the recipient is a follower or shares a group (not self, deleted or blocked).
  perform public._check_gift(v_user, p_recipient);
  if exists (select 1 from public.entitlements where user_id = p_recipient and book_id = p_book
                                                 and revoked_at is null) then
    perform public._raise('already_has_it');
  end if;
  if char_length(p_message) > 140 then
    perform public._raise('message_too_long');
  end if;

  select effective_price into v_price from public.book_effective where book_id = p_book;
  if p_expected_price is distinct from v_price then
    perform public._raise('price_changed', jsonb_build_object('price', v_price));
  end if;
  perform public._check_spend_rate(v_user);

  v_spend := public.spend_credits(v_user, v_price, 'gift_out', p_book, null, v_book.author_id, p_key,
    jsonb_build_object('price', v_price), p_recipient);
  insert into public.entitlements (user_id, book_id, scope, source, ledger_id)
  values (p_recipient, p_book, 'book', 'gift', (v_spend ->> 'ledger_id')::bigint);
  insert into public.gifts (sender_id, recipient_id, book_id, message, ledger_id)
  values (v_user, p_recipient, p_book, nullif(btrim(p_message), ''), (v_spend ->> 'ledger_id')::bigint)
  returning id into v_gift;
  perform pgmq.send('user_notify', jsonb_build_object('kind', 'gift_received', 'user_id', p_recipient,
    'from_user_id', v_user, 'book_id', p_book, 'gift_id', v_gift));

  return jsonb_build_object('ledger_id', (v_spend ->> 'ledger_id')::bigint, 'gift_id', v_gift,
    'spent', v_price, 'balance', (v_spend ->> 'balance')::int, 'status', 'sent');
end $function$
;

CREATE OR REPLACE FUNCTION public.admin_set_book_price(p_book uuid, p_price integer, p_reason text, p_prices jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  b public.books;
  v_old int;
  v_new int;
begin
  perform public._require_price_staff();
  if coalesce(btrim(p_reason), '') = '' then
    perform public._raise('reason_required');
  end if;
  if p_price is not null and (p_price < 1 or p_price > 100000) then
    perform public._raise('bad_amount');
  end if;
  select * into b from public.books where id = p_book for update;
  if not found or b.current_revision_id is null then
    perform public._raise('not_found');
  end if;
  -- A free book's price reads 0; saving one now would spread 0 over its chapters.
  if public._is_free(p_book) then
    perform public._raise('book_is_free');
  end if;
  select effective_price into v_old from public.book_effective where book_id = p_book;
  update public.books set price_override_credits = p_price,
    price_override_reason = case when p_price is null then null else btrim(p_reason) end
  where id = p_book;
  select effective_price into v_new from public.book_effective where book_id = p_book;
  perform public._apply_book_price(b.current_revision_id, v_new, p_prices);

  insert into public.book_price_history (book_id, revision_id, kind, old_credits, new_credits, reason, staff_id)
  values (p_book, b.current_revision_id, case when p_price is null then 'computed' else 'override' end,
          v_old, v_new, btrim(p_reason), auth.uid());
  perform public.write_audit('books', case when p_price is null then 'book.price_override_removed'
                                            else 'book.price_override' end,
    'book', p_book::text, b.title,
    format('Price %s → %s credits', v_old, v_new),
    jsonb_build_object('price', v_old, 'override', b.price_override_credits),
    jsonb_build_object('price', v_new, 'override', p_price), btrim(p_reason));
  return jsonb_build_object('old', v_old, 'new', v_new, 'mid_paygo', public._mid_paygo(p_book));
end $function$
;

CREATE OR REPLACE FUNCTION public.admin_book_access(p_book uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  b public.books;
  r public.book_revisions;
begin
  if not (public.is_staff() and public.staff_mfa_ok()) then
    raise exception 'Not allowed' using errcode = 'insufficient_privilege';
  end if;
  select * into b from public.books where id = p_book;
  if not found then
    return null;
  end if;
  select * into r from public.book_revisions where id = b.current_revision_id;
  return jsonb_build_object(
    'book', jsonb_build_object('id', b.id, 'title', b.title, 'status', b.status,
      'is_free', b.is_free, 'is_classic', b.is_classic),
    'revision', jsonb_build_object('id', r.id, 'revision_no', r.revision_no, 'words', r.words, 'pages', r.pages,
      'price', r.price_credits, 'preview_percent', r.preview_percent, 'free_through_ord', r.free_through_ord,
      'published_at', r.published_at,
      'published_by', (select full_name from public.profiles where id = r.published_by)),
    'effective_price', (select effective_price from public.book_effective where book_id = p_book),
    'price_override', case when b.price_override_credits is null then null else
      jsonb_build_object('credits', b.price_override_credits, 'reason', b.price_override_reason) end,
    'preview_override', case when b.preview_override_percent is null then null else
      jsonb_build_object('percent', b.preview_override_percent, 'reason', b.preview_override_reason) end,
    'mid_paygo', public._mid_paygo(p_book),
    'can_change_free', public.is_staff('publisher'),
    'can_change_price', public.has_permission('change_prices'),
    'can_change_preview', public.is_staff('publisher'),
    'chapters', coalesce((select jsonb_agg(jsonb_build_object('chapter_uid', c.chapter_uid, 'ord', c.ord,
        'kind', c.kind, 'parent_ord', c.parent_ord, 'title', c.title, 'words', c.words, 'pages', c.pages,
        'price', c.price_credits, 'free', c.ord <= r.free_through_ord) order by c.ord)
      from public.chapters c where c.revision_id = r.id), '[]'),
    'history', coalesce((select jsonb_agg(jsonb_build_object('at', h.created_at, 'kind', h.kind,
        'old', h.old_credits, 'new', h.new_credits, 'reason', h.reason,
        'who', coalesce(p.full_name, 'System')) order by h.created_at desc)
      from public.book_price_history h left join public.profiles p on p.id = h.staff_id
      where h.book_id = p_book), '[]')
  );
end $function$
;

CREATE OR REPLACE FUNCTION public.studio_books()
 RETURNS jsonb
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
  select coalesce(jsonb_agg(x order by x ->> 'updated_at' desc), '[]') from (
    select jsonb_build_object(
      'book_id', b.id, 'title', b.title, 'is_free', public._is_free(b.id),
      'live_revision_id', b.current_revision_id, 'book_status', b.status, 'updated_at', greatest(b.updated_at, r.updated_at),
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
    select coalesce(jsonb_agg(jsonb_build_object('id', x.id, 'name', x.full_name, 'avatar_url', x.avatar_url)
      order by x.pick nulls last, x.books desc, x.full_name), '[]') into v
    from (
      select p.id, p.full_name, p.avatar_url, s.position as pick, coalesce(k.books, 0) as books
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
      order by s.position nulls last, k.books desc nulls last, p.full_name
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
    select coalesce(jsonb_agg(jsonb_build_object('id', b.id, 'title', b.title, 'author_name', coalesce(case when b.is_classic then b.original_author end, p.full_name),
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
end $function$
;

CREATE OR REPLACE FUNCTION public.create_revision(p_meta jsonb, p_book uuid DEFAULT NULL::uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_uid uuid := auth.uid();
  v_staff boolean;
  v_book public.books;
  v_author uuid;
  v_src public.source_type;
  v_open record;
  v_rev public.book_revisions;
  v_meta jsonb;
  v_classic boolean := false;
begin
  if v_uid is null then
    raise exception 'create_revision: sign in first' using errcode = 'insufficient_privilege';
  end if;
  v_staff := public._has_staff_role(v_uid, array['publisher']::public.staff_role[]);
  v_src := (p_meta ->> 'source_type')::public.source_type;
  if v_src is null then
    raise exception 'create_revision: source_type required' using errcode = 'invalid_parameter_value';
  end if;
  select coalesce(jsonb_object_agg(key, value), '{}') into v_meta
  from jsonb_each(coalesce(p_meta, '{}'))
  where key in ('title', 'subtitle', 'description', 'genres', 'content_notes', 'age', 'language', 'original_author');

  if p_book is null then
    v_author := case when v_staff and p_meta ? 'author_id' then (p_meta ->> 'author_id')::uuid else v_uid end;
    if not exists (select 1 from public.profiles where id = v_author and is_author) then
      raise exception 'create_revision: not an author' using errcode = 'insufficient_privilege';
    end if;
    if nullif(trim(v_meta ->> 'title'), '') is null then
      raise exception 'create_revision: title required' using errcode = 'invalid_parameter_value';
    end if;
    v_classic := v_author is not distinct from public._house_author();
    if not v_classic then v_meta := v_meta - 'original_author'; end if;
    insert into public.books (author_id, title, subtitle, description, genres, is_classic, original_author)
    values (v_author, trim(v_meta ->> 'title'), v_meta ->> 'subtitle', v_meta ->> 'description',
            coalesce((select array_agg(g) from jsonb_array_elements_text(v_meta -> 'genres') g), '{}'),
            v_classic, nullif(btrim(v_meta ->> 'original_author'), ''))
    returning * into v_book;
  else
    select * into v_book from public.books where id = p_book for update;
    if not found then
      raise exception 'create_revision: book not found' using errcode = 'no_data_found';
    end if;
    v_author := v_book.author_id;
    if not v_book.is_classic then v_meta := v_meta - 'original_author'; end if;
    if v_author <> v_uid and not v_staff then
      raise exception 'create_revision: not your book' using errcode = 'insufficient_privilege';
    end if;
    if v_book.status in ('taken_down', 'rejected') then
      raise exception 'create_revision: this book is closed' using errcode = 'check_violation';
    end if;
  end if;

  if v_author <> v_uid and not coalesce((p_meta ->> 'rights_confirmed')::boolean, false) then
    raise exception 'create_revision: rights confirmation required' using errcode = 'invalid_parameter_value';
  end if;

  -- One revision in the pipeline at a time. A newer upload closes the earlier one only if confirmed.
  for v_open in
    select id, status from public.book_revisions
    where book_id = v_book.id
      and status in ('draft', 'processing', 'with_desk', 'needs_fixes', 'ready_for_review', 'scheduled')
    for update
  loop
    if not coalesce((p_meta ->> 'replace')::boolean, false) then
      raise exception 'create_revision: revision % is still open', v_open.id using errcode = 'unique_violation';
    end if;
    if v_open.status = 'draft' and v_uid = v_author then
      -- The author's own unsent draft: nobody sent it back, so nobody is told.
      update public.book_revisions set status = 'sent_back', sent_back_note = 'Replaced by a newer upload'
       where id = v_open.id;
    else
      perform public._send_back(v_open.id, v_uid, 'system', '[]', 'Replaced by a newer upload');
    end if;
  end loop;

  insert into public.book_revisions (book_id, revision_no, status, draft_step, source_type, uploaded_by,
                                     created_via, base_revision_id, meta)
  values (v_book.id,
          coalesce((select max(revision_no) from public.book_revisions where book_id = v_book.id), 0) + 1,
          'draft', 'upload', v_src, v_uid,
          (case when v_author <> v_uid then 'staff' else 'author' end)::public.revision_origin,
          v_book.current_revision_id, v_meta)
  returning * into v_rev;
  update public.book_revisions
     set source_key = format('src/%s/source.%s', v_rev.id, v_src),
         cover_key = format('src/%s/cover', v_rev.id),
         converted_key = case when v_src <> 'pdf' then format('src/%s/converted.epub', v_rev.id) end
   where id = v_rev.id
  returning * into v_rev;

  if v_author <> v_uid then
    perform public._audit(v_uid, 'books', 'book.upload_for_author', 'book_revision', v_rev.id::text, v_book.title,
      'Uploaded a book for its author', null, jsonb_build_object('author_id', v_author, 'source_type', v_src));
    perform public._notify('book_added_by_staff',
      jsonb_build_object('revision_id', v_rev.id, 'book_id', v_book.id, 'author_id', v_author));
  end if;

  return jsonb_build_object('book_id', v_book.id, 'revision_id', v_rev.id, 'revision_no', v_rev.revision_no,
                            'source_key', v_rev.source_key, 'cover_key', v_rev.cover_key,
                            'converted_key', v_rev.converted_key);
end $function$
;

CREATE OR REPLACE FUNCTION public.staff_revise_book(p_rev uuid, p_book uuid, p_meta jsonb, p_cover jsonb DEFAULT NULL::jsonb, p_note text DEFAULT NULL::text, p_actor uuid DEFAULT NULL::uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_uid uuid;
  v_book public.books;
  v_base public.book_revisions;
  v_meta jsonb;
  v_cur jsonb;
  v_fields text[];
  v_cover boolean := p_cover is not null;
  v_rev public.book_revisions;
  v_status public.revision_status;
begin
  perform public._require_service('staff_revise_book');
  v_uid := public._actor(p_actor, array['publisher']::public.staff_role[], 'staff_revise_book');
  select * into v_book from public.books where id = p_book for update;
  if not found then
    raise exception 'staff_revise_book: book not found' using errcode = 'no_data_found';
  end if;
  if v_book.current_revision_id is null or v_book.status <> 'live' then
    raise exception 'staff_revise_book: only a live book can be edited here' using errcode = 'check_violation';
  end if;
  select * into v_base from public.book_revisions where id = v_book.current_revision_id;
  if v_base.artifact_prefix is null or v_base.manifest_key is null then
    raise exception 'staff_revise_book: the live revision has no sealed files' using errcode = 'check_violation';
  end if;
  if exists (select 1 from public.book_revisions
             where book_id = p_book
               and status in ('draft', 'processing', 'with_desk', 'needs_fixes', 'ready_for_review', 'scheduled')) then
    raise exception 'staff_revise_book: another revision of this book is open' using errcode = 'unique_violation';
  end if;
  if v_cover and nullif(p_cover ->> 'sha256', '') is null then
    raise exception 'staff_revise_book: the new cover has not arrived' using errcode = 'invalid_parameter_value';
  end if;

  select coalesce(jsonb_object_agg(key, value), '{}') into v_meta
  from jsonb_each(coalesce(p_meta, '{}'))
  where key in ('title', 'subtitle', 'description', 'genres', 'content_notes', 'age', 'language', 'original_author');
  if not v_book.is_classic then v_meta := v_meta - 'original_author'; end if;
  if v_meta ? 'title' and nullif(trim(v_meta ->> 'title'), '') is null then
    raise exception 'staff_revise_book: title required' using errcode = 'invalid_parameter_value';
  end if;
  -- Publishing keeps the old genres for an empty list, so an empty list would never take effect.
  if v_meta ? 'genres' and jsonb_array_length(coalesce(v_meta -> 'genres', '[]')) = 0 then
    raise exception 'staff_revise_book: pick at least one genre' using errcode = 'invalid_parameter_value';
  end if;
  if v_meta ? 'title' then
    v_meta := v_meta || jsonb_build_object('title', trim(v_meta ->> 'title'));
  end if;

  -- What readers see now, to tell which fields really change.
  v_cur := jsonb_build_object(
    'title', v_book.title, 'subtitle', v_book.subtitle, 'description', v_book.description,
    'genres', to_jsonb(coalesce(v_book.genres, '{}')), 'content_notes', to_jsonb(coalesce(v_base.content_notes, '{}')),
    'age', v_base.age_rating, 'language', v_base.language, 'original_author', v_book.original_author);
  select coalesce(array_agg(key order by key), '{}') into v_fields
  from jsonb_each(v_meta)
  where value is distinct from coalesce(v_cur -> key, 'null'::jsonb);
  if cardinality(v_fields) = 0 and not v_cover then
    raise exception 'staff_revise_book: nothing changed' using errcode = 'invalid_parameter_value';
  end if;

  -- The new revision: the live one's files and counts, with its own identity and pipeline state.
  insert into public.book_revisions
  select (jsonb_populate_record(null::public.book_revisions, to_jsonb(v_base) || jsonb_build_object(
    'id', p_rev,
    'revision_no', (select max(revision_no) from public.book_revisions where book_id = p_book) + 1,
    'status', 'processing', 'draft_step', null, 'uploaded_by', v_uid, 'created_via', 'staff',
    'base_revision_id', v_base.id,
    'meta', coalesce(v_base.meta, '{}') || v_meta,
    'content_notes', coalesce(v_meta -> 'content_notes', to_jsonb(coalesce(v_base.content_notes, '{}'))),
    'age_rating', case when v_meta ? 'age' then v_meta ->> 'age' else v_base.age_rating end,
    'language', case when v_meta ? 'language' then v_meta ->> 'language' else v_base.language end,
    'cover_key', case when v_cover then format('src/%s/cover', p_rev) else v_base.cover_key end,
    'cover_sha256', case when v_cover then p_cover ->> 'sha256' else v_base.cover_sha256 end,
    'work_version', coalesce(v_base.sealed_work_version, v_base.work_version),
    'sealed_work_version', coalesce(v_base.sealed_work_version, v_base.work_version),
    'staff_edit', jsonb_build_object('fields', to_jsonb(v_fields), 'cover', v_cover), 'arrangement', false,
    'steps', (select jsonb_object_agg(s, now())
              from unnest(array['received', 'converted', 'chapters_found', 'checks', 'author_confirms']) s),
    'readiness', 0, 'fast_lane', false, 'published_at', null, 'published_by', null, 'schedule_at', null,
    'submitted_at', now(), 'chapters_confirmed_at', now(), 'assigned_to', null, 'last_activity_at', null,
    'review_opened_at', null, 'routed_at', null, 'due_at', null, 'late_alerted_at', null,
    'desk_claimed_by', null, 'desk_lease_until', null, 'desk_reason', null, 'sent_back_note', null,
    'status_reason', null, 'anchors_moved', null, 'created_at', now(), 'updated_at', now()))).*
  returning * into v_rev;

  insert into public.chapters
  select (jsonb_populate_record(null::public.chapters,
            to_jsonb(c) || jsonb_build_object('id', gen_random_uuid(), 'revision_id', p_rev))).*
  from public.chapters c where c.revision_id = v_base.id;
  insert into public.chapter_keys (revision_id, chapter_uid, wrapped_key, key_version, generation)
  select p_rev, k.chapter_uid, k.wrapped_key, k.key_version, k.generation
  from public.chapter_keys k where k.revision_id = v_base.id and k.revoked_at is null;
  insert into public.paragraph_anchors (revision_id, para_id, chapter_uid, ord, fingerprint, words, words_before)
  select p_rev, a.para_id, a.chapter_uid, a.ord, a.fingerprint, a.words, a.words_before
  from public.paragraph_anchors a where a.revision_id = v_base.id;

  if v_cover then
    perform public._insert_flags(p_rev, p_cover -> 'flags', 'worker');
  end if;
  insert into public.revision_diffs (revision_id, base_revision_id, cover_changed, metadata_changed,
                                     author_in_good_standing)
  values (p_rev, v_base.id, v_cover and (p_cover ->> 'sha256') is distinct from v_base.cover_sha256,
          cardinality(v_fields) > 0, public.author_in_good_standing(v_book.author_id));
  update public.revision_diffs set reasons = public._fast_lane_check(p_rev), fast_lane_eligible = false
   where revision_id = p_rev;
  v_status := public._route(p_rev);

  perform public._audit(v_uid, 'books', 'book.staff_edit', 'book_revision', p_rev::text, v_book.title,
    format('Saved revision %s: %s', v_rev.revision_no,
           array_to_string(v_fields || case when v_cover then array['cover'] else '{}'::text[] end, ', ')),
    null, jsonb_build_object('book_id', p_book, 'base_revision_id', v_base.id, 'fields', v_fields,
                             'cover', v_cover, 'status', v_status),
    nullif(trim(p_note), ''));

  return jsonb_build_object('book_id', p_book, 'revision_id', p_rev, 'revision_no', v_rev.revision_no,
                            'status', v_status);
end $function$
;

CREATE OR REPLACE FUNCTION public._publish_now(p_rev uuid, p_actor uuid, p_notify boolean, p_mode text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_rev public.book_revisions := public._lock_revision(p_rev);
  v_book public.books;
  v_prev uuid;
  v_first boolean;
  v_moved jsonb;
begin
  select * into v_book from public.books where id = v_rev.book_id;
  v_prev := v_book.current_revision_id;
  v_first := not exists (select 1 from public.book_revisions
                         where book_id = v_rev.book_id and id <> p_rev and published_at is not null);

  if v_prev is not null and v_prev <> p_rev then
    update public.book_revisions set status = 'superseded' where id = v_prev and status in ('live', 'unpublished');
  end if;
  update public.book_revisions
     set status = 'live', published_at = coalesce(published_at, now()), schedule_at = null,
         published_by = case when p_mode = 'fast_lane' then null else coalesce(p_actor, published_by) end,
         assigned_to = null, due_at = null, fast_lane = fast_lane or p_mode = 'fast_lane'
   where id = p_rev;
  update public.books set
    current_revision_id = p_rev,
    status = 'live',
    title = coalesce(nullif(v_rev.meta ->> 'title', ''), title),
    subtitle = coalesce(v_rev.meta ->> 'subtitle', subtitle),
    description = coalesce(v_rev.meta ->> 'description', description),
    original_author = case when v_rev.meta ? 'original_author'
                           then nullif(btrim(v_rev.meta ->> 'original_author'), '') else original_author end,
    genres = coalesce((select array_agg(g) from jsonb_array_elements_text(v_rev.meta -> 'genres') g), genres),
    new_arrival_until = case when v_first
                             then now() + make_interval(days => public._threshold('new_arrival_days')::int)
                             else new_arrival_until end,
    unpublish_reason = null, unpublished_at = null
  where id = v_rev.book_id;

  if v_prev is not null and v_prev <> p_rev then
    v_moved := public.migrate_anchors(v_prev, p_rev);
    -- Also for what comes after an arrangement, such as going back to the revision before it.
    if exists (select 1 from public.book_revisions where book_id = v_rev.book_id and arrangement) then
      perform public._after_arrangement(v_rev.book_id, v_prev, p_rev);
    end if;
    update public.book_revisions set anchors_moved = v_moved where id = p_rev;
  end if;

  perform public._audit(p_actor, 'books', 'book.publish', 'book_revision', p_rev::text, v_book.title,
    format('Published revision %s (%s)', v_rev.revision_no, p_mode),
    jsonb_build_object('current_revision_id', v_prev),
    jsonb_build_object('current_revision_id', p_rev, 'mode', p_mode, 'anchors_moved', v_moved));

  perform public._notify(case when p_mode = 'fast_lane' then 'update_live' else 'approved' end,
    jsonb_build_object('revision_id', p_rev, 'book_id', v_rev.book_id, 'author_id', v_book.author_id));
  if v_first and p_notify then
    perform public._notify('book_live', jsonb_build_object('book_id', v_rev.book_id, 'author_id', v_book.author_id));
  end if;

  return jsonb_build_object('status', 'live', 'revision_id', p_rev, 'previous_revision_id', v_prev,
                            'anchors_moved', v_moved);
end $function$
;

CREATE OR REPLACE FUNCTION public._fast_lane_check(p_rev uuid)
 RETURNS text[]
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  d public.revision_diffs;
  v_reasons text[] := '{}';
  v_author uuid;
begin
  select * into d from public.revision_diffs where revision_id = p_rev;
  if not found then return array['no_diff']; end if;
  select b.author_id into v_author from public.book_revisions r join public.books b on b.id = r.book_id
   where r.id = p_rev;
  -- Chapters put in another order, joined or renamed always get a person's look.
  if (select arrangement from public.book_revisions where id = p_rev) then
    v_reasons := array_append(v_reasons, 'arranged');
  end if;
  if d.changed_pct >= public._threshold('fast_lane_changed_pct') then v_reasons := array_append(v_reasons, 'changed_pct'); end if;
  if d.chapters_added > 0 or d.chapters_removed > 0 then v_reasons := array_append(v_reasons, 'chapters_changed'); end if;
  if d.cover_changed then v_reasons := array_append(v_reasons, 'cover_changed'); end if;
  if d.metadata_changed then v_reasons := array_append(v_reasons, 'metadata_changed'); end if;
  if not public.author_in_good_standing(v_author) then v_reasons := array_append(v_reasons, 'author_standing'); end if;
  if public.revision_score(p_rev) < public._threshold('ready_score') then v_reasons := array_append(v_reasons, 'score'); end if;
  if public.has_blocking_flag(p_rev) then v_reasons := array_append(v_reasons, 'blocking_flag'); end if;
  return v_reasons;
end $function$
;

CREATE OR REPLACE FUNCTION public.publish_revision(p_rev uuid, p_schedule_at timestamp with time zone DEFAULT NULL::timestamp with time zone, p_notify_followers boolean DEFAULT true, p_actor uuid DEFAULT NULL::uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_actor uuid := public._actor(p_actor, array['publisher']::public.staff_role[], 'publish_revision');
  v_rev public.book_revisions := public._lock_revision(p_rev);
  v_book public.books;
begin
  select * into v_book from public.books where id = v_rev.book_id;
  if v_rev.status = 'live' and v_book.current_revision_id = p_rev then
    return jsonb_build_object('status', 'live', 'revision_id', p_rev, 'already', true);
  end if;
  if v_rev.status not in ('ready_for_review', 'scheduled') then
    raise exception 'publish_revision: not ready for review' using errcode = 'check_violation';
  end if;
  -- One Publisher may finish a classic alone (owner decision, 28 Dec 2026). Only for the house
  -- account's books, so a real author's book always needs a second person: one that was moved from an
  -- author still needs them for its first publish.
  if (v_actor = v_book.author_id or v_actor = v_rev.uploaded_by)
     and not (v_book.is_classic and v_book.author_id is not distinct from public._house_author()
              and (v_book.classic_from is null or v_book.current_revision_id is not null)) then
    raise exception 'publish_revision: you cannot publish your own book' using errcode = 'insufficient_privilege';
  end if;
  if public.has_blocking_flag(p_rev) then
    raise exception 'publish_revision: blocking issues are open' using errcode = 'check_violation';
  end if;
  if v_rev.sealed_generation is distinct from v_rev.generation or v_rev.manifest_key is null then
    raise exception 'publish_revision: the sealed book is not ready' using errcode = 'check_violation';
  end if;
  if v_rev.price_credits is null or not coalesce(public._chapter_prices_ok(p_rev), false) then
    raise exception 'publish_revision: chapter prices do not add up to the book price' using errcode = 'check_violation';
  end if;
  if v_rev.preview_cut_para_id is null or v_rev.preview_percent is null then
    raise exception 'publish_revision: preview cut missing' using errcode = 'check_violation';
  end if;

  if p_schedule_at is not null and p_schedule_at > now() then
    update public.book_revisions set status = 'scheduled', schedule_at = p_schedule_at, published_by = v_actor,
      notify_followers = p_notify_followers, assigned_to = null, due_at = null where id = p_rev;
    update public.books set status = 'scheduled' where id = v_book.id and current_revision_id is null;
    perform public._audit(v_actor, 'books', 'book.schedule', 'book_revision', p_rev::text, v_book.title,
      format('Scheduled for %s', p_schedule_at), jsonb_build_object('status', v_rev.status),
      jsonb_build_object('status', 'scheduled', 'schedule_at', p_schedule_at));
    return jsonb_build_object('status', 'scheduled', 'revision_id', p_rev, 'schedule_at', p_schedule_at);
  end if;

  return public._publish_now(p_rev, v_actor, p_notify_followers, 'manual');
end $function$
;

-- ─── Free on and off ────────────────────────────────────────────────────────
-- Classics are always free and have no switch. A book under a copyright claim stays as it is.
create function public._set_free(p_book uuid, p_on boolean, p_actor uuid, p_reason text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  b public.books;
begin
  if p_on is null then perform public._raise('bad_value'); end if;
  select * into b from public.books where id = p_book for update;
  if b.is_classic then perform public._raise('classic_is_free'); end if;
  if b.claim_hold_at is not null or b.status in ('taken_down', 'rejected') then
    perform public._raise('book_on_hold');
  end if;
  if b.is_free <> p_on then
    update public.books set is_free = p_on where id = p_book;
    perform public._audit(p_actor, 'books', case when p_on then 'book.free_on' else 'book.free_off' end,
      'book', p_book::text, b.title,
      case when p_on then 'Made free to read' else 'Back to its price' end,
      jsonb_build_object('is_free', b.is_free), jsonb_build_object('is_free', p_on), p_reason);
  end if;
  return jsonb_build_object('is_free', p_on);
end $$;

create function public.author_set_free(p_book uuid, p_on boolean) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_user uuid := public._uid();
begin
  if v_user is null
     or not exists (select 1 from public.books where id = p_book and author_id = v_user)
     or public._author_state(v_user) <> 'active' then
    perform public._raise('not_found');
  end if;
  return public._set_free(p_book, p_on, v_user, null);
end $$;

-- p_actor is for the service role only.
create function public.staff_set_free(p_book uuid, p_on boolean, p_reason text, p_actor uuid default null)
returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_actor uuid := public._actor(p_actor, array['publisher']::public.staff_role[], 'staff_set_free');
begin
  if auth.uid() is not null and not public.staff_mfa_ok() then
    raise exception 'staff_set_free: not allowed' using errcode = 'insufficient_privilege';
  end if;
  if coalesce(btrim(p_reason), '') = '' then perform public._raise('reason_required'); end if;
  if not exists (select 1 from public.books where id = p_book) then perform public._raise('not_found'); end if;
  return public._set_free(p_book, p_on, v_actor, btrim(p_reason));
end $$;

-- ─── Arranging a live book ──────────────────────────────────────────────────
-- Worker (service role), for the book's author or a Publisher (p_actor). The Worker has already copied
-- the live working copy under p_rev and applied the chapter changes; p_result is what they come to, as
-- for confirm_chapters. The new revision is a draft whose chapters are confirmed: submit_revision seals
-- it and sends it to review. p_base is the live revision the changes were made on.
-- p_meta (Publishers only): title, subtitle, description, original_author.
create function public.open_arrangement(p_rev uuid, p_book uuid, p_base uuid, p_actor uuid, p_result jsonb,
                                        p_meta jsonb default '{}') returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_book public.books;
  v_base public.book_revisions;
  v_rev public.book_revisions;
  v_staff boolean;
  v_meta jsonb := '{}';
begin
  perform public._require_service('open_arrangement');
  select * into v_book from public.books where id = p_book for update;
  if not found then
    raise exception 'open_arrangement: book not found' using errcode = 'no_data_found';
  end if;
  v_staff := p_actor is distinct from v_book.author_id;
  if p_actor is null
     or (v_staff and not public._has_staff_role(p_actor, array['publisher']::public.staff_role[]))
     or (not v_staff and public._author_state(p_actor) <> 'active') then
    raise exception 'open_arrangement: not your book' using errcode = 'insufficient_privilege';
  end if;
  if v_book.status <> 'live' or v_book.current_revision_id is null or v_book.claim_hold_at is not null then
    raise exception 'open_arrangement: only a live book can be arranged here' using errcode = 'check_violation';
  end if;
  if v_book.current_revision_id is distinct from p_base then
    raise exception 'open_arrangement: the live book changed meanwhile' using errcode = 'serialization_failure';
  end if;
  if exists (select 1 from public.book_revisions
             where book_id = p_book
               and status in ('draft', 'processing', 'with_desk', 'needs_fixes', 'ready_for_review', 'scheduled')) then
    raise exception 'open_arrangement: another revision of this book is open' using errcode = 'unique_violation';
  end if;
  select * into v_base from public.book_revisions where id = p_base;

  if v_staff then
    select coalesce(jsonb_object_agg(key, case when jsonb_typeof(value) = 'string'
                                               then to_jsonb(btrim(value #>> '{}')) else value end), '{}')
    into v_meta
    from jsonb_each(coalesce(p_meta, '{}'))
    where key in ('title', 'subtitle', 'description') or (key = 'original_author' and v_book.is_classic);
    if v_meta ? 'title' and coalesce(v_meta ->> 'title', '') = '' then
      raise exception 'open_arrangement: title required' using errcode = 'invalid_parameter_value';
    end if;
  end if;

  insert into public.book_revisions
  select (jsonb_populate_record(null::public.book_revisions, to_jsonb(v_base) || jsonb_build_object(
    'id', p_rev,
    'revision_no', (select max(revision_no) from public.book_revisions where book_id = p_book) + 1,
    'status', 'draft', 'draft_step', 'preview', 'arrangement', true,
    'uploaded_by', p_actor, 'created_via', case when v_staff then 'staff' else 'author' end,
    'base_revision_id', v_base.id,
    'meta', coalesce(v_base.meta, '{}') || v_meta,
    'work_version', coalesce(v_base.sealed_work_version, v_base.work_version),
    -- Nothing is sealed yet: the text files are made from the new chapters.
    'generation', 0, 'sealed_generation', null, 'sealed_work_version', null, 'artifact_prefix', null,
    'manifest_key', null, 'live_preview_percent', null, 'staff_edit', null,
    'steps', (select jsonb_object_agg(s, now()) from unnest(array['received', 'converted', 'chapters_found', 'checks']) s),
    'readiness', 0, 'fast_lane', false, 'published_at', null, 'published_by', null, 'schedule_at', null,
    'submitted_at', null, 'chapters_confirmed_at', now(), 'assigned_to', null, 'last_activity_at', null,
    'review_opened_at', null, 'routed_at', null, 'due_at', null, 'late_alerted_at', null,
    'desk_claimed_by', null, 'desk_lease_until', null, 'desk_reason', null, 'sent_back_note', null,
    'status_reason', null, 'anchors_moved', null, 'created_at', now(), 'updated_at', now()))).*
  returning * into v_rev;
  perform public._apply_counts(p_rev, p_result);
  perform public._replace_chapters(p_rev, p_result -> 'chapters');
  -- What staff already dismissed on the live revision stays dismissed.
  insert into public.book_flags
  select (jsonb_populate_record(null::public.book_flags,
            to_jsonb(f) || jsonb_build_object('id', gen_random_uuid(), 'revision_id', p_rev))).*
  from public.book_flags f where f.revision_id = v_base.id and f.status = 'dismissed';
  perform public._insert_flags(p_rev, p_result -> 'flags', 'worker');
  if v_staff then
    perform public._audit(p_actor, 'books', 'book.arrange', 'book_revision', p_rev::text, v_book.title,
      format('Changed the chapters (revision %s)', v_rev.revision_no),
      jsonb_build_object('base_revision_id', v_base.id,
                         'chapters', (select count(*) from public.chapters where revision_id = v_base.id)),
      jsonb_build_object('chapters', jsonb_array_length(p_result -> 'chapters'), 'meta', v_meta));
  end if;
  return jsonb_build_object('book_id', p_book, 'revision_id', p_rev, 'revision_no', v_rev.revision_no,
                            'status', 'draft', 'readiness', public._rescore(p_rev),
                            'words', (p_result ->> 'words')::int, 'pages', (p_result ->> 'pages')::int,
                            'price_credits', (p_result ->> 'price_credits')::int);
end $$;

-- What a chapter change means for readers, for the review page: chapters of the live revision that the
-- new one no longer has, and how many readers paid for each. Staff only.
create function public.admin_chapter_changes(p_rev uuid) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  r public.book_revisions;
begin
  if not (public.is_staff() and public.staff_mfa_ok()) then
    raise exception 'Not allowed' using errcode = 'insufficient_privilege';
  end if;
  select * into r from public.book_revisions where id = p_rev;
  if not found or r.base_revision_id is null then return null; end if;
  return jsonb_build_object(
    'arrangement', r.arrangement,
    'gone', coalesce((select jsonb_agg(jsonb_build_object('chapter_uid', o.chapter_uid, 'title', o.title,
        'paid_readers', (select count(distinct e.user_id) from public.entitlements e
                         where e.book_id = r.book_id and e.chapter_uid = o.chapter_uid and e.revoked_at is null))
        order by o.ord)
      from public.chapters o where o.revision_id = r.base_revision_id
        and not exists (select 1 from public.chapters n where n.revision_id = p_rev and n.chapter_uid = o.chapter_uid)), '[]'),
    'added', coalesce((select jsonb_agg(jsonb_build_object('chapter_uid', n.chapter_uid, 'title', n.title) order by n.ord)
      from public.chapters n where n.revision_id = p_rev
        and not exists (select 1 from public.chapters o where o.revision_id = r.base_revision_id
                          and o.chapter_uid = n.chapter_uid)), '[]'),
    'renamed', coalesce((select jsonb_agg(jsonb_build_object('chapter_uid', n.chapter_uid, 'old', o.title,
        'title', n.title) order by n.ord)
      from public.chapters n join public.chapters o on o.revision_id = r.base_revision_id
        and o.chapter_uid = n.chapter_uid where n.revision_id = p_rev and n.title is distinct from o.title), '[]'),
    -- Kept chapters whose place among the kept ones changed.
    'moved', coalesce((select jsonb_agg(jsonb_build_object('chapter_uid', k.chapter_uid, 'title', k.title) order by k.n)
      from (select n.chapter_uid, n.title, row_number() over (order by n.ord) as n,
              row_number() over (order by o.ord) as o
            from public.chapters n join public.chapters o on o.revision_id = r.base_revision_id
              and o.chapter_uid = n.chapter_uid
            where n.revision_id = p_rev) k where k.n <> k.o), '[]'));
end $$;

-- The authors row fills itself, so having no picks at all is a real choice; publish_shelf takes an
-- empty draft as "nothing changed".
create function public.clear_shelf(p_section uuid) returns void
language plpgsql security definer set search_path = '' as $$
declare
  h public.home_sections;
  v_before jsonb;
begin
  perform public.require_permission('curate_discover');
  h := public._section(p_section);
  if h.key <> 'authors' then
    raise exception 'only the authors row can be empty' using errcode = '22023';
  end if;
  select coalesce(jsonb_agg(jsonb_build_object('id', item_id, 'pinned', pinned, 'excluded', excluded)
    order by position), '[]') into v_before from public.shelf_items where section_id = p_section;
  delete from public.shelf_drafts where section_id = p_section;
  delete from public.shelf_items where section_id = p_section;
  update public.home_sections set updated_by = auth.uid(), updated_at = now() where id = p_section;
  perform public.write_audit('discover', 'shelf.publish', 'home_section', h.key, h.title, null, v_before, '[]'::jsonb);
end $$;
revoke all on function public.clear_shelf(uuid) from public, anon;
grant execute on function public.clear_shelf(uuid) to authenticated, service_role;

-- ─── Going back a step while uploading (flow 11 rule 17) ─────────────────────
-- The author corrects a draft's title, subtitle, genres and description without sending the file
-- again. Like the details of a new upload, they reach a live book only when the update is published.
create function public.author_draft_details(p_rev uuid, p_meta jsonb) returns void
language plpgsql security definer set search_path = '' as $$
declare
  v_user uuid := public._uid();
  v_rev public.book_revisions;
  v_book public.books;
  v_meta jsonb;
begin
  v_rev := public._lock_revision(p_rev);
  select * into v_book from public.books where id = v_rev.book_id for update;
  if v_user is null or v_book.author_id <> v_user or public._author_state(v_user) <> 'active' then
    perform public._raise('not_found');
  end if;
  if v_rev.status <> 'draft' or coalesce(v_rev.draft_step, 'upload') not in ('chapters', 'preview') then
    raise exception 'author_draft_details: this book was already sent' using errcode = 'check_violation';
  end if;
  select coalesce(jsonb_object_agg(key, case when jsonb_typeof(value) = 'string'
                                             then to_jsonb(btrim(value #>> '{}')) else value end), '{}')
  into v_meta from jsonb_each(coalesce(p_meta, '{}')) where key in ('title', 'subtitle', 'description', 'genres');
  if coalesce(v_meta ->> 'title', 'x') = '' or length(v_meta ->> 'title') > 200
     or length(v_meta ->> 'subtitle') > 200 or length(v_meta ->> 'description') > 5000
     or (v_meta ? 'genres' and (jsonb_typeof(v_meta -> 'genres') <> 'array'
                                or jsonb_array_length(v_meta -> 'genres') not between 1 and 5)) then
    raise exception 'author_draft_details: bad details' using errcode = 'invalid_parameter_value';
  end if;
  update public.book_revisions set meta = coalesce(meta, '{}') || v_meta where id = p_rev;
  -- A book nobody has read yet takes them at once, so My books shows the new title.
  if v_book.current_revision_id is null then
    update public.books set
      title = coalesce(v_meta ->> 'title', title),
      subtitle = coalesce(v_meta ->> 'subtitle', subtitle),
      description = coalesce(v_meta ->> 'description', description),
      genres = case when v_meta ? 'genres'
                    then (select array_agg(g) from jsonb_array_elements_text(v_meta -> 'genres') g) else genres end
    where id = v_book.id;
  end if;
end $$;
revoke all on function public.author_draft_details(uuid, jsonb) from public, anon;
grant execute on function public.author_draft_details(uuid, jsonb) to authenticated, service_role;

-- Changed your mind about chapter changes that aren't sent yet: the draft goes, and the live book can
-- be edited again. For whoever made it: the author, or a Publisher for one staff made.
create function public.discard_arrangement(p_rev uuid) returns void
language plpgsql security definer set search_path = '' as $$
declare
  v_user uuid := public._uid();
  v_rev public.book_revisions;
  v_book public.books;
begin
  v_rev := public._lock_revision(p_rev);
  select * into v_book from public.books where id = v_rev.book_id;
  if v_user is null or not (
    case when v_rev.uploaded_by = v_book.author_id then v_user = v_book.author_id
         else public._has_staff_role(v_user, array['publisher']::public.staff_role[]) end) then
    perform public._raise('not_found');
  end if;
  if not v_rev.arrangement or v_rev.status <> 'draft' then
    raise exception 'discard_arrangement: this book was already sent' using errcode = 'check_violation';
  end if;
  delete from public.book_revisions where id = p_rev;
  if v_user <> v_book.author_id then
    perform public._audit(v_user, 'books', 'book.arrange_discard', 'book', v_book.id::text, v_book.title,
      format('Discarded the chapter changes in revision %s', v_rev.revision_no),
      jsonb_build_object('revision_id', p_rev), null);
  end if;
end $$;
revoke all on function public.discard_arrangement(uuid) from public, anon;
grant execute on function public.discard_arrangement(uuid) to authenticated, service_role;

-- Browsing by price: a free book costs nothing, so it comes first.
CREATE OR REPLACE FUNCTION public.list_books(p_genre text DEFAULT NULL::text, p_length_bands text[] DEFAULT NULL::text[], p_sort text DEFAULT 'most_read'::text, p_cursor jsonb DEFAULT NULL::jsonb, p_limit integer DEFAULT 20)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_sort text := coalesce(p_sort, 'most_read');
  v_limit int := least(greatest(coalesce(p_limit, 20), 1), 50);
  v_items jsonb;
  v_next jsonb;
begin
  perform public._uid();
  if v_sort not in ('most_read', 'newest', 'price') then
    raise exception 'unknown sort' using errcode = '22023';
  end if;
  with base as (
    select c.id, public._book_json(c) as j, case v_sort
        when 'most_read' then -coalesce(r.readers_7d, 0)::numeric * 1000000 + coalesce(r.rank, 999999)
        when 'newest' then -extract(epoch from c.published_at)::numeric
        else case when c.is_free then 0 else c.price_credits::numeric end end as sk
    from public.catalog_books c
    left join public.book_rankings r on r.book_id = c.id and r.kind = 'hourly'
      and r.snapshot_at = public._latest_hourly()
    where (p_genre is null or exists (select 1 from unnest(c.genres) x where lower(x) = lower(public._genre_name(p_genre))))
      and public._in_bands(c.price_credits, p_length_bands)
  ), page as (
    select * from base
    where p_cursor is null or (sk, id) > ((p_cursor ->> 'k')::numeric, (p_cursor ->> 'id')::uuid)
    order by sk, id limit v_limit
  )
  select coalesce(jsonb_agg(j order by sk, id), '[]'),
    (select jsonb_build_object('k', sk, 'id', id) from page order by sk desc, id desc limit 1)
  into v_items, v_next from page;
  return jsonb_build_object('items', v_items, 'count', public.count_books(p_genre, p_length_bands),
    'next', case when jsonb_array_length(v_items) = v_limit then v_next end);
end $function$;

-- staff_set_cover, now also for the author of a draft.
create or replace function public.staff_set_cover(p_rev uuid, p_upload uuid, p_cover jsonb, p_note text default null,
                                       p_actor uuid default null) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_uid uuid;
  v_rev public.book_revisions;
  v_key text := format('src/%s/cover', p_upload);
  v_title text;
  v_score int;
begin
  perform public._require_service('staff_set_cover');
  v_rev := public._lock_revision(p_rev);
  -- The author, while the upload is still theirs to finish in Studio; else a Publisher.
  if v_rev.status = 'draft' and p_actor = (select author_id from public.books where id = v_rev.book_id)
     and public._author_state(p_actor) = 'active' then
    v_uid := p_actor;
  else
    v_uid := public._actor(p_actor, array['publisher']::public.staff_role[], 'staff_set_cover');
  end if;
  if v_rev.status = 'processing' then
    raise exception 'staff_set_cover: this book is still being processed' using errcode = 'check_violation';
  end if;
  if v_rev.status not in ('draft', 'with_desk', 'needs_fixes', 'ready_for_review')
     or (v_rev.status = 'draft' and coalesce(v_rev.draft_step, 'upload') not in ('chapters', 'preview')) then
    raise exception 'staff_set_cover: this revision cannot take a new cover' using errcode = 'check_violation';
  end if;
  if p_upload is null or nullif(p_cover ->> 'sha256', '') is null then
    raise exception 'staff_set_cover: the new cover has not arrived' using errcode = 'invalid_parameter_value';
  end if;
  if exists (select 1 from public.book_revisions where id = p_upload or cover_key = v_key) then
    raise exception 'staff_set_cover: this cover was already saved' using errcode = 'unique_violation';
  end if;

  update public.book_revisions set cover_key = v_key, cover_sha256 = p_cover ->> 'sha256' where id = p_rev;

  -- The old cover's flags go with it; the new one brings its own.
  update public.book_flags set status = 'fixed', fixed_by = v_uid
   where revision_id = p_rev and status = 'open' and check_key in ('cover_too_small', 'cover_aspect');
  perform public._insert_flags(p_rev, p_cover -> 'flags', 'worker');
  -- An update already compared with the live revision; one not sealed yet is compared at its seal.
  update public.revision_diffs d
     set cover_changed = (p_cover ->> 'sha256') is distinct from b.cover_sha256
    from public.book_revisions b
   where d.revision_id = p_rev and b.id = d.base_revision_id;
  v_score := public._rescore(p_rev);

  select title into v_title from public.books where id = v_rev.book_id;
  perform public._audit(v_uid, 'books', 'book.set_cover', 'book_revision', p_rev::text, v_title,
    format('%s the cover of revision %s', case when v_rev.cover_sha256 is null then 'Added' else 'Replaced' end,
           v_rev.revision_no),
    jsonb_build_object('cover_key', v_rev.cover_key, 'cover_sha256', v_rev.cover_sha256),
    jsonb_build_object('cover_key', v_key, 'cover_sha256', p_cover ->> 'sha256'),
    nullif(trim(p_note), ''));

  return jsonb_build_object('book_id', v_rev.book_id, 'revision_id', p_rev, 'revision_no', v_rev.revision_no,
                            'status', v_rev.status, 'cover_key', v_key, 'readiness', v_score);
end $$;

revoke all on function public._set_free(uuid, boolean, uuid, text), public.author_set_free(uuid, boolean),
  public.staff_set_free(uuid, boolean, text, uuid), public.admin_chapter_changes(uuid),
  public.open_arrangement(uuid, uuid, uuid, uuid, jsonb, jsonb) from public, anon, authenticated;
grant execute on function public.author_set_free(uuid, boolean), public.staff_set_free(uuid, boolean, text, uuid),
  public.admin_chapter_changes(uuid) to authenticated, service_role;
grant execute on function public.open_arrangement(uuid, uuid, uuid, uuid, jsonb, jsonb) to service_role;
