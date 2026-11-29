-- Flow 13 rule 22 (spec check 13-14): staff can Ask for document on a bank account, but nothing
-- could write `id_document_key`, so the review sat on "Nothing uploaded yet". The api Worker now
-- takes the author's upload (PUT /v1/earnings/id-document), stores it in R2 under
-- id-documents/<author>/ and records it here. The author sees when it arrived (a new column, granted
-- like the other masked columns); the key itself stays staff-only (admin_bank_account).
alter table public.author_bank_accounts add column id_document_uploaded_at timestamptz;
grant select (id_document_uploaded_at) on public.author_bank_accounts to authenticated;

-- Service role only (the Worker, after it stored the file). Only the author's live account under
-- review, and only once staff asked for a document. Answers the previous key so the Worker can
-- remove the file it replaces.
create function public.record_id_document(p_author uuid, p_key text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  b public.author_bank_accounts;
begin
  perform public._require_service('record_id_document');
  if p_key is null or p_key !~ ('^id-documents/' || p_author::text || '/[0-9a-f-]{36}\.(jpg|png|pdf)$') then
    perform public._raise('bad_key');
  end if;
  select * into b from public.author_bank_accounts
  where author_id = p_author and status = 'needs_review' for update;
  if b.id is null or b.document_requested_at is null then
    perform public._raise('no_document_requested');
  end if;
  update public.author_bank_accounts set id_document_key = p_key, id_document_uploaded_at = now()
  where id = b.id;
  perform public._audit(p_author, 'money', 'bank_account.document_uploaded', 'author_bank_account', b.id::text,
    b.bank_name || ' ••••' || b.account_last4, 'ID document uploaded by the author', null,
    jsonb_build_object('author_id', p_author, 'replaced', b.id_document_key is not null), null);
  return jsonb_build_object('id', b.id, 'previous_key', b.id_document_key, 'uploaded_at', now());
end $$;

revoke all on function public.record_id_document(uuid, text) from public, anon, authenticated;
grant execute on function public.record_id_document(uuid, text) to service_role;
