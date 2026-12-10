-- SideRift cloud saves. Run this once in Supabase → SQL Editor.
-- One row per guide; each signed-in Discord user can only see and change
-- their own rows (row-level security).

create table if not exists public.guides (
  id          text        not null,
  user_id     uuid        not null default auth.uid() references auth.users (id) on delete cascade,
  data        jsonb       not null default '{}'::jsonb,
  deleted     boolean     not null default false,
  updated_at  timestamptz not null default now(),
  primary key (user_id, id),
  -- Guards against abuse: a real guide is a few KB.
  constraint guides_data_size check (octet_length(data::text) < 250000),
  constraint guides_id_length check (char_length(id) between 1 and 64)
);

alter table public.guides enable row level security;

-- Newer Supabase projects don't expose new tables automatically. Signed-in
-- users need table access; the policies below still limit them to their own
-- rows. Signed-out visitors (anon) get nothing.
grant select, insert, update, delete on table public.guides to authenticated;
revoke all on table public.guides from anon;

drop policy if exists "Users read their own guides"   on public.guides;
drop policy if exists "Users add their own guides"    on public.guides;
drop policy if exists "Users update their own guides" on public.guides;
drop policy if exists "Users delete their own guides" on public.guides;

create policy "Users read their own guides"
  on public.guides for select to authenticated
  using (auth.uid() = user_id);

create policy "Users add their own guides"
  on public.guides for insert to authenticated
  with check (auth.uid() = user_id);

create policy "Users update their own guides"
  on public.guides for update to authenticated
  using (auth.uid() = user_id)
  with check (auth.uid() = user_id);

create policy "Users delete their own guides"
  on public.guides for delete to authenticated
  using (auth.uid() = user_id);
