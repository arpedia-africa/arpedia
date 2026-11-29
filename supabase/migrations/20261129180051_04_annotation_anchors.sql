-- Flow 04 · spec check 04-10 (server half, rules 41 and 44). When the reader opens a new revision
-- the app re-anchors an annotation (paragraph id and char offsets, then the quote, else the
-- paragraph start with "moved") and sends it again with the new `revision_id`. The conflict update
-- kept only kind, colour, CFI and note, so a re-anchored row kept its old revision and offsets and
-- `moved` could never be set from the app. Now an update also takes `revision_id`, `chapter_uid`,
-- the durable anchor (`start_para_id`, `start_char`, `end_para_id`, `end_char`), `quote` and
-- `moved`, each only when the batch item carries that key, so an edit that sends only the colour or
-- the note keeps the stored anchor (a null revision or chapter keeps the stored one too). `moved` is
-- false on a new row unless the app says otherwise. A `revision_id` of another book is refused.
-- Everything else (sharing, gate, bookmark limit, last write wins) is as in 20261124003700.

create or replace function public.upsert_annotations(p_batch jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_user uuid := public._uid();
  i jsonb;
  r public.book_revisions;
  v_at timestamptz;
  v_out jsonb := '[]';
  v_row public.annotations;
  v_kind text;
  v_vis text;
  v_group uuid;
begin
  if jsonb_typeof(p_batch) <> 'array' or jsonb_array_length(p_batch) > 200 then
    perform public._raise('bad_batch');
  end if;
  for i in select * from jsonb_array_elements(p_batch) loop
    v_kind := i ->> 'kind';
    v_at := least(coalesce((i ->> 'updated_at')::timestamptz, now()), now());
    v_vis := coalesce(i ->> 'visibility', 'private');
    if v_vis not in ('private', 'club') then perform public._raise('bad_batch'); end if;
    -- An anchor names a revision of its own book (a re-anchored row moves to the book's new one).
    if i ->> 'revision_id' is not null and not exists (
         select 1 from public.book_revisions br
         where br.id = (i ->> 'revision_id')::uuid and br.book_id = (i ->> 'book_id')::uuid) then
      perform public._raise('bad_batch');
    end if;
    -- A tombstone is stored private: nothing about a deleted note is shared.
    v_group := case when v_vis = 'club' and not coalesce((i ->> 'deleted')::boolean, false)
                    then (i ->> 'shared_group_id')::uuid end;
    -- Shared with a club: highlights and notes only, and only to a group the reader is in (not banned).
    if v_vis = 'club' and not coalesce((i ->> 'deleted')::boolean, false) and (
         v_kind = 'bookmark' or v_group is null or not public.is_group_member(v_group, v_user)) then
      perform public._raise('not_member');
    end if;
    if not coalesce((i ->> 'deleted')::boolean, false) then
      r := public._readable_revision(v_user, (i ->> 'book_id')::uuid);
      -- Highlights only exist in text the reader can open (rule 37).
      if v_kind <> 'bookmark' and (i ->> 'revision_id')::uuid = r.id
         and not public._para_readable(v_user, (i ->> 'book_id')::uuid, r.id, (i ->> 'chapter_uid')::uuid,
                                       i ->> 'end_para_id') then
        perform public._raise('beyond_gate');
      end if;
      if v_kind = 'bookmark' and not exists (
           select 1 from public.annotations where user_id = v_user and client_id = (i ->> 'client_id')::uuid)
         and (select count(*) from public.annotations where user_id = v_user and book_id = (i ->> 'book_id')::uuid
                and kind = 'bookmark' and deleted_at is null) >= 200 then
        perform public._raise('bookmark_limit');
      end if;
    end if;

    insert into public.annotations as a (client_id, user_id, book_id, revision_id, kind, color, cfi_range,
      chapter_uid, start_para_id, start_char, end_para_id, end_char, quote, note_text, visibility,
      shared_group_id, moved, deleted_at, created_at, updated_at)
    values ((i ->> 'client_id')::uuid, v_user, (i ->> 'book_id')::uuid, (i ->> 'revision_id')::uuid, v_kind,
      case when v_kind = 'bookmark' then null else coalesce(i ->> 'color', 'yellow') end, i ->> 'cfi_range',
      (i ->> 'chapter_uid')::uuid, i ->> 'start_para_id', coalesce((i ->> 'start_char')::int, 0),
      i ->> 'end_para_id', coalesce((i ->> 'end_char')::int, 0), left(i ->> 'quote', 500),
      case when v_kind = 'note' then nullif(btrim(i ->> 'note_text'), '') end,
      case when v_group is null then 'private' else 'club' end, v_group, coalesce((i ->> 'moved')::boolean, false),
      case when coalesce((i ->> 'deleted')::boolean, false) then v_at end, v_at, v_at)
    on conflict (user_id, client_id) do update set
      kind = excluded.kind, color = excluded.color, cfi_range = excluded.cfi_range,
      note_text = excluded.note_text, visibility = excluded.visibility, shared_group_id = excluded.shared_group_id,
      -- Re-anchoring (rule 44): only the keys the item carries; a missing key keeps what is stored.
      revision_id = coalesce(excluded.revision_id, a.revision_id),
      chapter_uid = coalesce(excluded.chapter_uid, a.chapter_uid),
      start_para_id = case when i ? 'start_para_id' then excluded.start_para_id else a.start_para_id end,
      start_char = case when i ? 'start_char' then excluded.start_char else a.start_char end,
      end_para_id = case when i ? 'end_para_id' then excluded.end_para_id else a.end_para_id end,
      end_char = case when i ? 'end_char' then excluded.end_char else a.end_char end,
      quote = case when i ? 'quote' then excluded.quote else a.quote end,
      moved = case when i ? 'moved' then excluded.moved else a.moved end,
      deleted_at = excluded.deleted_at, updated_at = excluded.updated_at
    where a.updated_at < excluded.updated_at and a.book_id = excluded.book_id;

    select * into v_row from public.annotations where user_id = v_user and client_id = (i ->> 'client_id')::uuid;
    if v_row.book_id is distinct from (i ->> 'book_id')::uuid then
      perform public._raise('key_reused');
    end if;
    v_out := v_out || jsonb_build_array(public._annotation_json(v_row));
  end loop;
  return v_out;
end $$;
