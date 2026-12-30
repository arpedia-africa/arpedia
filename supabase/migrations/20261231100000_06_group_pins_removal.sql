-- Flow 06 · rules 24 and 26, flow 08 rule 21: whoever runs a group can take a message out of it, and
-- everyone sees what is pinned.

-- Your own message: "This message was deleted". Somebody else's, by the group's owner or moderators:
-- "Removed by a moderator", with the text kept 30 days as for staff removals. Never in private
-- messages, and a moderator can't remove what the owner wrote.
create or replace function public.delete_message(p_message uuid, p_group uuid default null) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  x public.messages;
  g public.groups;
begin
  select * into x from public.messages where id = p_message for update;
  if x.id is null or (p_group is not null and x.group_id <> p_group) then
    raise exception 'not_allowed' using errcode = 'insufficient_privilege';
  end if;

  if x.sender_id is distinct from auth.uid() then
    select * into g from public.groups where id = x.group_id;
    if g.kind = 'dm' or not public.is_group_mod(x.group_id)
       or (x.sender_id = g.owner_id and auth.uid() is distinct from g.owner_id) then
      raise exception 'not_allowed' using errcode = 'insufficient_privilege';
    end if;
    if x.state = 'visible' then
      perform public._set_content_state('message', x.id, 'removed');
      delete from public.message_pins where message_id = x.id;
    elsif x.state <> 'removed' then
      raise exception 'not_allowed' using errcode = 'insufficient_privilege';
    end if;
    return jsonb_build_object('group_id', x.group_id, 'message_id', x.id, 'state', 'removed');
  end if;

  if x.state = 'deleted' then
    return jsonb_build_object('group_id', x.group_id, 'message_id', x.id, 'state', 'deleted');
  end if;
  -- Removed or auto-hidden messages belong to moderation; the sender can't overwrite that.
  if x.state <> 'visible' then
    raise exception 'not_allowed' using errcode = 'insufficient_privilege';
  end if;
  if x.body is not null and exists (select 1 from public.reports r where r.content_type = 'message'
                                      and r.content_id = x.id and r.status <> 'resolved') then
    insert into public.message_retained (message_id, body) values (x.id, x.body)
    on conflict (message_id) do nothing;
  end if;
  update public.messages set state = 'deleted', body = null, quote = null, state_changed_at = now()
   where id = x.id;
  delete from public.message_pins where message_id = x.id;
  return jsonb_build_object('group_id', x.group_id, 'message_id', x.id, 'state', 'deleted');
end $$;

create or replace function public.pin_message(p_group uuid, p_message uuid) returns void
language plpgsql security definer set search_path = '' as $$
begin
  if not (public.is_group_mod(p_group) or public.is_community_staff()) then
    raise exception 'not_allowed' using errcode = 'insufficient_privilege';
  end if;
  if not exists (select 1 from public.messages where id = p_message and group_id = p_group and state = 'visible') then
    raise exception 'not_found' using errcode = 'P0002';
  end if;
  perform 1 from public.groups where id = p_group for update;
  -- Hidden or removed by moderation since: nobody sees these pins, so they don't use up the three.
  delete from public.message_pins p using public.messages x
   where p.group_id = p_group and x.id = p.message_id and x.state <> 'visible';
  if exists (select 1 from public.message_pins where group_id = p_group and message_id = p_message) then
    return;
  end if;
  if (select count(*) from public.message_pins where group_id = p_group) >= 3 then
    raise exception 'pin_limit' using errcode = '23514';
  end if;
  insert into public.message_pins (group_id, message_id, pinned_by) values (p_group, p_message, auth.uid());
end $$;

create or replace function public.get_group(p_group uuid) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  uid uuid := auth.uid();
  g public.groups;
  m public.group_members;
  v_block record;
  v_blocked_here int;
begin
  select * into g from public.groups where id = p_group;
  if g.id is null
     or not (public.is_group_member(p_group)
             or (g.visibility = 'public' and g.archived_at is null)
             or (g.kind <> 'dm' and public.is_community_staff())) then
    raise exception 'not_found' using errcode = 'P0002';
  end if;
  select * into m from public.group_members where group_id = p_group and user_id = uid and banned_at is null;
  select * into v_block from public.post_block_for(p_group, uid);
  select count(*) into v_blocked_here from public.group_members x
   where x.group_id = p_group and x.banned_at is null and public.has_blocked(uid, x.user_id);

  return jsonb_build_object(
    'id', g.id, 'kind', g.kind,
    'name', case when g.kind = 'dm' then
              (select public.sender_name(o.user_id) from public.group_members o
               where o.group_id = g.id and o.user_id <> uid limit 1) else g.name end,
    'description', g.description, 'avatar_url', g.avatar_url, 'owner_id', g.owner_id,
    'visibility', g.visibility, 'who_can_post', g.who_can_post,
    'slow_mode_seconds', g.slow_mode_seconds, 'member_count', g.member_count,
    'live_count', case when g.member_count > 10000 then 0 else g.live_count end,
    'is_member', m.user_id is not null, 'role', m.role,
    'notify_muted_until', m.notify_muted_until, 'last_read_at', m.last_read_at,
    'post_block', v_block.reason, 'post_block_until', v_block.until,
    'blocked_here', case when g.member_count <= 3 then v_blocked_here else 0 end,
    'weekly', case when g.weekly_book_id is null then null else jsonb_build_object(
      'book_id', g.weekly_book_id,
      'title', (select b.title from public.books b where b.id = g.weekly_book_id),
      'from', g.weekly_from_chapter, 'to', g.weekly_to_chapter, 'note', g.weekly_note) end,
    'pins', coalesce((select jsonb_agg(p.message_id order by p.pinned_at desc)
                      from public.message_pins p where p.group_id = g.id), '[]'::jsonb),
    -- The words too: a pinned message is often older than the page of messages the app has loaded.
    -- A pin you hid for yourself (you blocked the sender or reported it) is left out; the owner and
    -- moderators get it without its words, so they can still unpin it.
    'pinned', coalesce((select jsonb_agg(jsonb_build_object('id', x.id,
                                'body', case when not h.hidden then coalesce(x.body, x.quote ->> 'text') end,
                                'sender_name', public.sender_name(x.sender_id)) order by p.pinned_at desc)
                        from public.message_pins p
                        join public.messages x on x.id = p.message_id
                        cross join lateral (select public.has_blocked(uid, x.sender_id)
                            or exists (select 1 from public.reports r where r.reporter_id = uid
                                         and r.content_type = 'message' and r.content_id = x.id) as hidden) h
                        where p.group_id = g.id and x.state = 'visible'
                          and (not h.hidden or public.is_group_mod(g.id))), '[]'::jsonb)
  );
end $$;
