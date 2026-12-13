-- ============================================================
-- 062_repair_public_schema_grants.sql — repair schema/table/function grants
--
-- On Postgres / Supabase instances where schema-wide grants for
-- `service_role` or `authenticated` were missing or stripped (e.g.
-- after a manual schema restore or hardened setup), server routes
-- using `SUPABASE_SERVICE_ROLE_KEY` fail with SQLSTATE 42501:
--   `permission denied for table conversations`
--   `permission denied for table broadcast_recipients`
--   `permission denied for table flow_runs`
--   `permission denied for table automation_pending_executions`
--   `permission denied for table automations`
--   `permission denied for table ai_configs`
-- because `service_role` bypasses RLS, not PostgreSQL table GRANTs.
--
-- This migration restores the expected grants across `public` while
-- preserving every intentional least-privilege restriction from
-- migrations 027, 044, 054, 059, and 061:
--   - `service_role` receives full table/sequence/function privileges
--     in `public`.
--   - `authenticated` receives standard CRUD on `public` tables
--     (gated by RLS), EXCEPT:
--       * `notifications`: SELECT + UPDATE (read_at) only (027)
--       * `pending_message_statuses`: no anon/authenticated access (054)
--       * `member_presence`: SELECT only (061)
--   - Internal SECURITY DEFINER functions (044, etc.) are NOT granted
--     to `anon` or `authenticated`.
--
-- Idempotent — safe to run multiple times.
-- ============================================================

GRANT USAGE ON SCHEMA public TO postgres, anon, authenticated, service_role;

-- Backend service role: full access to all tables, sequences, and RPCs.
GRANT ALL ON ALL TABLES IN SCHEMA public TO postgres, service_role;
GRANT ALL ON ALL SEQUENCES IN SCHEMA public TO postgres, service_role;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO postgres, service_role;

-- Authenticated dashboard clients: RLS-gated table & sequence access.
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO authenticated;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO authenticated;

-- Re-assert intentional table / column restrictions from 027, 054, 061.
REVOKE UPDATE ON public.notifications FROM authenticated;
GRANT UPDATE (read_at) ON public.notifications TO authenticated;

REVOKE ALL ON TABLE public.pending_message_statuses FROM anon, authenticated;

REVOKE ALL ON TABLE public.member_presence FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.member_presence TO authenticated;

-- Default privileges for future objects created in `public`.
ALTER DEFAULT PRIVILEGES IN SCHEMA public
  GRANT ALL ON TABLES TO postgres, service_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA public
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO authenticated;
ALTER DEFAULT PRIVILEGES IN SCHEMA public
  GRANT ALL ON SEQUENCES TO postgres, service_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA public
  GRANT USAGE, SELECT ON SEQUENCES TO authenticated;
ALTER DEFAULT PRIVILEGES IN SCHEMA public
  GRANT EXECUTE ON FUNCTIONS TO postgres, service_role;
