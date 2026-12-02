create table if not exists public.human_replays (
  id uuid primary key default gen_random_uuid(),
  human_id uuid not null references public.humans(id) on delete cascade,
  day date not null,
  send_after timestamptz not null,
  claimed_at timestamptz, sent_at timestamptz,
  text text, approach text, subject text, model text,
  created_at timestamptz not null default now()
);
alter table public.human_replays enable row level security; -- server only (service key), no public policies
