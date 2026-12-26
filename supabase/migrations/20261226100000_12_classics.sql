-- Arpedia Classics (owner request, 26 Dec 2026): public-domain books that Arpedia publishes itself.
--
-- A classic belongs to the house author ("Arpedia") instead of the person who uploaded the file,
-- carries a "Classic" tag wherever its cover shows, and has its own Home section and full list. It
-- still appears in New arrivals, Top 10 and every other list like any live book.

alter table public.books
  add column is_classic boolean not null default false,
  -- The author the book was moved from, so taking it out of Classics gives it back. No foreign key: a
  -- second one to profiles would make every "books with its author" embed ambiguous.
  add column classic_from uuid;
create index books_classic_idx on public.books (id) where is_classic;

-- One house author at most. Nobody signs in as it.
alter table public.author_profiles add column is_house boolean not null default false;
create unique index author_profiles_one_house on public.author_profiles (is_house) where is_house;

create function public._house_author() returns uuid
language sql stable security definer set search_path = '' as $$
  select user_id from public.author_profiles where is_house
$$;

-- Setup, once per environment, for an auth user made for it (docs/launch/RUNBOOK.md). Payouts stay
-- paused: Arpedia does not pay itself.
create function public.make_house_author(p_user uuid, p_name text, p_bio text default '',
                                         p_photo_url text default null) returns void
language plpgsql security definer set search_path = '' as $$
begin
  perform public._require_service('make_house_author');
  update public.profiles set full_name = btrim(p_name), is_author = true, is_reader = false,
    onboarding_step = 'done', avatar_url = p_photo_url, bio = p_bio
  where id = p_user;
  if not found then perform public._raise('not_found'); end if;
  insert into public.author_profiles (user_id, pen_name, bio, photo_url, is_house, payouts_paused,
                                      payouts_paused_reason)
  values (p_user, btrim(p_name), p_bio, p_photo_url, true, true, 'House account');
end $$;

-- Publisher or Super admin: move a book into or out of Classics. p_actor is for the service role only.
-- Money already earned stays with whoever earned it (credit_ledger keeps its own author_id).
create function public.staff_set_classic(p_book uuid, p_on boolean, p_actor uuid default null) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_actor uuid := public._actor(p_actor, array['publisher']::public.staff_role[], 'staff_set_classic');
  v_house uuid := public._house_author();
  b public.books;
  v_to uuid;
begin
  if auth.uid() is not null and not public.staff_mfa_ok() then
    raise exception 'staff_set_classic: not allowed' using errcode = 'insufficient_privilege';
  end if;
  if p_on is null then perform public._raise('bad_value'); end if;
  if v_house is null then
    raise exception 'staff_set_classic: no house author' using errcode = 'check_violation';
  end if;
  select * into b from public.books where id = p_book for update;
  if not found then perform public._raise('not_found'); end if;
  if b.is_classic = p_on then
    return jsonb_build_object('is_classic', b.is_classic, 'author_id', b.author_id);
  end if;
  v_to := case when p_on then v_house else coalesce(b.classic_from, b.author_id) end;
  update public.books set is_classic = p_on, author_id = v_to,
    classic_from = case when p_on and b.author_id <> v_house then b.author_id end
  where id = p_book;
  perform public._audit(v_actor, 'books', case when p_on then 'book.classic_on' else 'book.classic_off' end,
    'book', p_book::text, b.title,
    case when p_on then 'Moved to Arpedia Classics' else 'Taken out of Arpedia Classics' end,
    jsonb_build_object('is_classic', b.is_classic, 'author_id', b.author_id),
    jsonb_build_object('is_classic', p_on, 'author_id', v_to));
  return jsonb_build_object('is_classic', p_on, 'author_id', v_to);
end $$;

-- What the app needs to tag classics on every screen: the live classics' covers, and the house
-- author (no tips or messages: nobody reads that inbox).
create function public.get_classics() returns jsonb
language sql stable security definer set search_path = '' as $$
  select case when auth.uid() is null then null else jsonb_build_object(
    'author_id', public._house_author(),
    'covers', coalesce((select jsonb_agg(c.cover_key order by c.id) from public.catalog_books c
                        join public.books b on b.id = c.id
                        where b.is_classic and c.cover_key is not null), '[]'::jsonb)) end
$$;

create or replace function public._dm_block(p_reader uuid, p_author uuid) returns text
language sql stable security definer set search_path = '' as $$
  select case
    when p_reader = p_author then 'own_profile'
    when public.has_blocked(p_reader, p_author) then 'blocked'
    when public._author_state(p_author) <> 'active' then 'author_unavailable'
    when p_author = public._house_author() then 'author_unavailable'
    when public.has_blocked(p_author, p_reader) then 'author_unavailable'
  end
$$;

revoke all on function public._house_author(), public.make_house_author(uuid, text, text, text),
  public.staff_set_classic(uuid, boolean, uuid), public.get_classics() from public, anon, authenticated;
grant execute on function public._house_author(), public.make_house_author(uuid, text, text, text) to service_role;
grant execute on function public.staff_set_classic(uuid, boolean, uuid), public.get_classics()
  to authenticated, service_role;

-- ─── Home section ───────────────────────────────────────────────────────────
alter table public.home_sections drop constraint home_sections_key_check;
alter table public.home_sections add constraint home_sections_key_check check (key in ('trending', 'authors',
  'new_arrivals', 'top10', 'recommended', 'coming_soon', 'genres', 'following', 'classics'));

-- After New arrivals. The app shows the first 10 on Home and all of them on See all.
do $$
declare
  v_pos int;
begin
  if exists (select 1 from public.home_sections where key = 'classics') then return; end if;
  select coalesce((select position + 1 from public.home_sections where key = 'new_arrivals'),
                  (select coalesce(max(position), 0) + 1 from public.home_sections))
  into v_pos;
  update public.home_sections set position = position + 1 where position >= v_pos;
  insert into public.home_sections (key, title, kind, position, visible, config)
  values ('classics', 'Arpedia Classics', 'automatic', v_pos, true, '{"max_items":100}');
end $$;

create or replace function public._section_items(h public.home_sections, p_uid uuid) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_max int := coalesce((h.config ->> 'max_items')::int, 10);
  v jsonb;
begin
  if h.key = 'trending' then
    select coalesce(jsonb_agg(public._book_json(c) order by s.position), '[]') into v
    from public.shelf_items s join public.catalog_books c on c.id = s.item_id
    where s.section_id = h.id and s.item_type = 'book' and not s.excluded;
  elsif h.key = 'authors' then
    select coalesce(jsonb_agg(jsonb_build_object('id', p.id, 'name', p.full_name, 'avatar_url', p.avatar_url)
      order by s.position), '[]') into v
    from public.shelf_items s join public.profiles p on p.id = s.item_id and p.deleted_at is null
    where s.section_id = h.id and s.item_type = 'author' and not s.excluded;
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
    select coalesce(jsonb_agg(jsonb_build_object('id', b.id, 'title', b.title, 'author_name', p.full_name,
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
end $$;
