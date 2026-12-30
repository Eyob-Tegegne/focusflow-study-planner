-- ============================================================
-- FocusFlow Study Planner — Supabase database setup
-- Run this whole file once in Supabase: SQL Editor -> New query
-- -> paste -> Run. It is safe to run again.
--
-- Design: one row per student. The student's whole FocusFlow
-- state (courses, tasks, timetable, notes...) is stored as one
-- JSON document in `state`. This keeps sync simple and readable.
-- ============================================================

create table if not exists public.user_state (
  user_id    uuid primary key references auth.users (id) on delete cascade,
  state      jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now()
);

-- Keep updated_at honest on every update.
create or replace function public.touch_user_state_updated_at()
returns trigger
language plpgsql
as $$
begin
  new.updated_at = now();
  return new;
end;
$$;

drop trigger if exists user_state_touch on public.user_state;
create trigger user_state_touch
  before update on public.user_state
  for each row execute function public.touch_user_state_updated_at();

-- ------------------------------------------------------------
-- Row Level Security: the heart of the privacy model.
-- With RLS on, the public anon key alone can read NOTHING.
-- A signed-in student can only touch the row whose user_id
-- equals their own auth id. There is no policy for anonymous
-- users, so guests get no database access at all.
-- ------------------------------------------------------------
alter table public.user_state enable row level security;

drop policy if exists "user_state_select_own" on public.user_state;
create policy "user_state_select_own"
  on public.user_state for select
  to authenticated
  using (auth.uid() = user_id);

drop policy if exists "user_state_insert_own" on public.user_state;
create policy "user_state_insert_own"
  on public.user_state for insert
  to authenticated
  with check (auth.uid() = user_id);

drop policy if exists "user_state_update_own" on public.user_state;
create policy "user_state_update_own"
  on public.user_state for update
  to authenticated
  using (auth.uid() = user_id)
  with check (auth.uid() = user_id);

drop policy if exists "user_state_delete_own" on public.user_state;
create policy "user_state_delete_own"
  on public.user_state for delete
  to authenticated
  using (auth.uid() = user_id);

-- Basic size guard: refuse absurdly large state documents (~2 MB).
-- FocusFlow also checks size in the browser before saving.
alter table public.user_state
  drop constraint if exists user_state_size_guard;
alter table public.user_state
  add constraint user_state_size_guard
  check (pg_column_size(state) < 2000000);

-- Data API privileges: signed-in students may use the table, but
-- Row Level Security above limits each student to their own row.
-- Anonymous/guest users receive no table access.
revoke all on table public.user_state from anon;
grant select, insert, update, delete on table public.user_state to authenticated;
