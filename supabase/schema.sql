ï»¿-- Supabase SQL schema for âçµæç¬è®°â
-- 1) å¨ Supabase Dashboard æå¼ SQL Editor
-- 2) å¤å¶ç²è´´å¹¶æ§è¡æ¬æä»¶

-- UUID çæå½æ°ï¼gen_random_uuidï¼
create extension if not exists pgcrypto;

create table if not exists public.notes (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references auth.users(id) on delete cascade,

  title text not null default '',
  content text not null default '',
  tags text[] not null default '{}'::text[],

  pinned boolean not null default false,
  color text not null default '#6C5CE7',
  image text,

  is_public boolean not null default false,

  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists notes_owner_id_idx on public.notes(owner_id);
create index if not exists notes_is_public_idx on public.notes(is_public);
create index if not exists notes_updated_at_idx on public.notes(updated_at desc);

create or replace function public.set_updated_at()
returns trigger
language plpgsql
as $$
begin
  new.updated_at = now();
  return new;
end;
$$;

drop trigger if exists set_notes_updated_at on public.notes;
create trigger set_notes_updated_at
before update on public.notes
for each row
execute function public.set_updated_at();

alter table public.notes enable row level security;

-- å¬å¼ç¬è®°ï¼ä»»ä½äººï¼å«æªç»å½ï¼é½è½è¯»å
drop policy if exists "Public can read public notes" on public.notes;
create policy "Public can read public notes"
on public.notes
for select
to anon, authenticated
using (is_public = true);

-- ç§æç¬è®°ï¼ä»æ¬äººå¯è¯»
drop policy if exists "Users can read own notes" on public.notes;
create policy "Users can read own notes"
on public.notes
for select
to authenticated
using (owner_id = auth.uid());

-- ä»æ¬äººå¯åï¼å¢/æ¹/å ï¼
drop policy if exists "Users can insert own notes" on public.notes;
create policy "Users can insert own notes"
on public.notes
for insert
to authenticated
with check (owner_id = auth.uid());

drop policy if exists "Users can update own notes" on public.notes;
create policy "Users can update own notes"
on public.notes
for update
to authenticated
using (owner_id = auth.uid())
with check (owner_id = auth.uid());

drop policy if exists "Users can delete own notes" on public.notes;
create policy "Users can delete own notes"
on public.notes
for delete
to authenticated
using (owner_id = auth.uid());

-- ================================
-- Profiles: display author name
-- ================================
create table if not exists public.profiles (
  id uuid primary key references auth.users(id) on delete cascade,
  display_name text not null default '',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists profiles_display_name_idx on public.profiles(display_name);

drop trigger if exists set_profiles_updated_at on public.profiles;
create trigger set_profiles_updated_at
before update on public.profiles
for each row
execute function public.set_updated_at();

alter table public.profiles enable row level security;

drop policy if exists "Public can read profiles" on public.profiles;
create policy "Public can read profiles"
on public.profiles
for select
to anon, authenticated
using (true);

drop policy if exists "Users can insert own profile" on public.profiles;
create policy "Users can insert own profile"
on public.profiles
for insert
to authenticated
with check (id = auth.uid());

drop policy if exists "Users can update own profile" on public.profiles;
create policy "Users can update own profile"
on public.profiles
for update
to authenticated
using (id = auth.uid())
with check (id = auth.uid());

-- Create profile for new users
create or replace function public.handle_new_user()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  insert into public.profiles (id, display_name)
  values (
    new.id,
    coalesce(
      nullif(new.raw_user_meta_data->>'display_name', ''),
      nullif(split_part(new.email, '@', 1), ''),
      '用户'
    )
  )
  on conflict (id) do update
    set display_name = excluded.display_name,
        updated_at = now();

  return new;
end;
$$;

drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created
after insert on auth.users
for each row execute function public.handle_new_user();

-- Backfill profiles for existing users
insert into public.profiles (id, display_name)
select
  id,
  coalesce(
    nullif(raw_user_meta_data->>'display_name', ''),
    nullif(split_part(email, '@', 1), ''),
    '用户'
  )
from auth.users
on conflict (id) do nothing;


-- ======================================
-- login_history: login IP/location
-- ======================================
create table if not exists public.login_history (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  ip text,
  location text,
  user_agent text,
  created_at timestamptz not null default now()
);

create index if not exists login_history_user_id_idx on public.login_history(user_id);
create index if not exists login_history_created_at_idx on public.login_history(created_at desc);

alter table public.login_history enable row level security;

drop policy if exists "Users can insert own login history" on public.login_history;
create policy "Users can insert own login history"
on public.login_history
for insert
to authenticated
with check (user_id = auth.uid());

drop policy if exists "Users can read own login history" on public.login_history;
create policy "Users can read own login history"
on public.login_history
for select
to authenticated
using (user_id = auth.uid());

