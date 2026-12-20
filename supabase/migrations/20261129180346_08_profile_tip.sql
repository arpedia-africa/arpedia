-- Flow 08 · spec check 08-14 (server half, rule 1 and "Tip"): the author profile's Tip button works
-- for every author, not only one with a live book. `tip_author` (flow 03) takes a book, so the app
-- hid Tip for an author with no live book. `tip_author_profile` tips the author directly: the same
-- presets (`tip_presets`), 140-character note, spend rate, idempotency key and earning per credit
-- (reason `tip`, author earning from `spend_credits`), with no book on the ledger row or the `tips`
-- row, like a paid author message (flow 08 rule 25). Statements already group book-less earnings
-- (`_statement_rows`, left join on books). Who can be tipped follows the author DM rules
-- (`_dm_block`): not yourself, not an author you blocked or who blocked you, not a suspended or
-- deleted author (rule 10, "Not taking messages right now"). Money rules are unchanged.

create function public.tip_author_profile(p_author uuid, p_credits integer, p_note text, p_key text)
returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_user uuid := public._uid();
  v_block text;
  v_spend jsonb;
  v_tip uuid;
  v_prior public.credit_ledger;
begin
  perform pg_advisory_xact_lock(hashtext(v_user::text));
  select * into v_prior from public.credit_ledger where idempotency_key = 'u:' || v_user || ':' || p_key;
  if found then
    select id into v_tip from public.tips where ledger_id = v_prior.id;
    return jsonb_build_object('ledger_id', v_prior.id, 'tip_id', v_tip,
      'spent', -(select sum(delta) from public.credit_ledger where txn_id = v_prior.txn_id),
      'balance', public._balance(v_user), 'status', 'sent');
  end if;

  if p_author is null or public._author_state(p_author) in ('not_author', 'gone') then
    perform public._raise('not_found');
  end if;
  v_block := public._dm_block(v_user, p_author);
  if v_block = 'own_profile' then
    perform public._raise('own_book');
  elsif v_block is not null then
    perform public._raise(v_block);
  end if;
  if p_credits is null or not (public._config('tip_presets') @> to_jsonb(p_credits)) then
    perform public._raise('bad_amount');
  end if;
  if char_length(p_note) > 140 then
    perform public._raise('message_too_long');
  end if;
  perform public._check_spend_rate(v_user);

  v_spend := public.spend_credits(v_user, p_credits, 'tip', null, null, p_author, p_key,
    jsonb_build_object('credits', p_credits, 'source', 'profile'));
  insert into public.tips (ledger_id, from_user_id, author_id, book_id, credits, note)
  values ((v_spend ->> 'ledger_id')::bigint, v_user, p_author, null, p_credits, nullif(btrim(p_note), ''))
  returning id into v_tip;
  perform pgmq.send('user_notify', jsonb_build_object('kind', 'tip_received', 'user_id', p_author,
    'from_user_id', v_user, 'tip_id', v_tip, 'credits', p_credits));

  return jsonb_build_object('ledger_id', (v_spend ->> 'ledger_id')::bigint, 'tip_id', v_tip,
    'spent', p_credits, 'balance', (v_spend ->> 'balance')::int, 'status', 'sent');
end $$;

revoke all on function public.tip_author_profile(uuid, integer, text, text) from public, anon, service_role;
grant execute on function public.tip_author_profile(uuid, integer, text, text) to authenticated;
