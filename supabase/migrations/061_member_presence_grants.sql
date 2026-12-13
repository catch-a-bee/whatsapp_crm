-- ============================================================
-- 061_member_presence_grants.sql — explicit grants for member_presence
--
-- Migration 024 created `member_presence` (with RLS enabled and a
-- SELECT policy using `is_account_member(account_id)`) and the
-- SECURITY DEFINER `touch_presence` RPC, without explicit table or
-- function GRANT statements.
--
-- On Postgres / Supabase instances where default table privileges for
-- `authenticated` were not inherited (or were revoked/hardened),
-- `usePresence` fails with:
--   `permission denied for table member_presence` (SQLSTATE 42501)
-- because PostgreSQL checks table-level privileges before evaluating
-- RLS policies.
--
-- Access model (matching migration 024's design):
--   - `PUBLIC` and `anon` have no table or RPC privileges.
--   - `authenticated` may only SELECT from `member_presence` (filtered
--     by the `member_presence_select` RLS policy) and EXECUTE
--     `touch_presence(TEXT)`. All writes flow through `touch_presence`.
--   - `service_role` retains full access.
--
-- Idempotent — safe to run multiple times.
-- ============================================================

REVOKE ALL ON TABLE public.member_presence FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.member_presence TO authenticated;
GRANT ALL ON TABLE public.member_presence TO service_role;

ALTER FUNCTION public.touch_presence(TEXT) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.touch_presence(TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.touch_presence(TEXT) TO authenticated, service_role;
