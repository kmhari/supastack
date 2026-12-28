-- Log volume control (Studio: Project Settings > General > Logs).
-- 'all' keeps every log line; 'errors_only' makes the project's vector drop
-- Postgres lines below ERROR and gateway responses below 400.
ALTER TABLE supabase_instances
  ADD COLUMN IF NOT EXISTS log_debug_mode text NOT NULL DEFAULT 'all';
