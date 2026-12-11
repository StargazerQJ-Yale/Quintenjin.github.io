-- Cross-visitor trends for the site's "For you" panel (recommend.js).
-- Run once in the Supabase SQL editor. Visitors can only insert anonymous
-- (random visitor id, page part) events and read aggregate statistics; raw rows stay private.

create table if not exists public.rec_events (
  id         bigint generated always as identity primary key,
  session    uuid        not null,
  item       text        not null check (item ~ '^[a-z0-9-]{1,40}$'),
  created_at timestamptz not null default now(),
  unique (session, item)
);

create index if not exists rec_events_created_at on public.rec_events (created_at);

alter table public.rec_events enable row level security;
grant insert on public.rec_events to anon;

-- Anyone may record that a random visitor id read a part of the page; nobody may read rows back.
drop policy if exists "anonymous inserts" on public.rec_events;
create policy "anonymous inserts" on public.rec_events
  for insert to anon with check (true);

-- Basic abuse limits: at most 40 parts per visitor id, at most 300 events per minute site-wide.
create or replace function public.rec_events_guard() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if (select count(*) from public.rec_events where session = new.session) >= 40 then
    raise exception 'too many events for this visitor';
  end if;
  if (select count(*) from public.rec_events where created_at > now() - interval '1 minute') >= 300 then
    raise exception 'rate limited';
  end if;
  return new;
end $$;

drop trigger if exists rec_events_guard on public.rec_events;
create trigger rec_events_guard before insert on public.rec_events
  for each row execute function public.rec_events_guard();

-- Aggregates for the panel:
--   trending: visitors per part, with a 7-day exponential decay ("heat")
--   pairs:    item-item cosine similarity, co(a,b) / sqrt(n_a · n_b), for pairs seen together twice or more
create or replace function public.rec_stats(days int default 30) returns json
language sql stable security definer set search_path = public as $$
  with recent as (
    select session, item, created_at from public.rec_events
    where created_at > now() - make_interval(days => least(greatest(days, 1), 90))
  ),
  counts as (
    select item, count(*) as n,
           sum(exp(-extract(epoch from now() - created_at) / 86400 / 7)) as heat
    from recent group by item
  ),
  pairs as (
    select a.item as a, b.item as b, count(*) as co
    from recent a join recent b on a.session = b.session and a.item < b.item
    group by 1, 2
  )
  select json_build_object(
    'visitors', (select count(distinct session) from recent),
    'trending', coalesce((select json_agg(json_build_object('item', item, 'n', n, 'heat', round(heat::numeric, 3)) order by heat desc) from counts), '[]'::json),
    'pairs', coalesce((
      select json_agg(json_build_object('a', p.a, 'b', p.b, 'sim', round((p.co / sqrt(ca.n * cb.n))::numeric, 4)))
      from pairs p join counts ca on ca.item = p.a join counts cb on cb.item = p.b
      where p.co >= 2), '[]'::json)
  );
$$;

grant execute on function public.rec_stats(int) to anon;
