-- A staff check refuses an access token whose session has ended (29 Dec 2026).
--
-- Signing somebody out deletes their Auth session, but the access token they already hold stays valid
-- for up to an hour, and staff_session_fresh() let a token through when its session was not found. So
-- after "Reset two-step", or after an invite took over an account that somebody else had opened, the
-- old token still passed every staff check until it expired. Now the session must still exist.
-- A token with no session_id (none are issued to people) is treated as before.
create or replace function public.staff_session_fresh() returns boolean
language sql stable security definer set search_path = '' as $$
  select nullif(auth.jwt() ->> 'session_id', '') is null or exists (
    select 1 from auth.sessions s
    where s.id = nullif(auth.jwt() ->> 'session_id', '')::uuid
      and s.created_at > now() - interval '12 hours'
  )
$$;
