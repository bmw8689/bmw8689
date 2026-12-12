-- 《像素邻里》阶段2 建表 SQL（在 Supabase SQL Editor 运行）
create table if not exists players (
  id text primary key,            -- 客户端生成的玩家ID
  name text not null default '无名侠客',
  coins int not null default 120,
  credits int not null default 100,
  save jsonb not null default '{}',   -- 建筑/地块等私有存档
  created_at timestamptz default now(),
  last_seen timestamptz default now()
);

create table if not exists quests (
  id bigint generated always as identity primary key,
  issuer text not null,
  assignee text,
  kind text not null,             -- gather|visit|build|defeat
  params jsonb not null default '{}',
  reward int not null,
  status text not null default 'open',  -- open|accepted|done|disputed|expired
  created_at timestamptz default now(),
  expires_at timestamptz default now() + interval '3 days'
);

create table if not exists reviews (
  id bigint generated always as identity primary key,
  quest_id bigint references quests(id),
  from_p text not null,
  to_p text not null,
  stars int not null check (stars between 1 and 5),
  note text default '',
  created_at timestamptz default now()
);

create table if not exists world (
  key text primary key,           -- 如 'plots' 公共地块注册表
  data jsonb not null default '{}'
);
insert into world(key, data) values ('plots', '[]') on conflict do nothing;

-- 开启行级安全（MVP 阶段先放开 anon 读写，阶段3收紧为按玩家ID校验）
alter table players enable row level security;
alter table quests enable row level security;
alter table reviews enable row level security;
alter table world enable row level security;

create policy "anon all players" on players for all to anon using (true) with check (true);
create policy "anon all quests" on quests for all to anon using (true) with check (true);
create policy "anon all reviews" on reviews for all to anon using (true) with check (true);
create policy "anon read world" on world for select to anon using (true);
create policy "anon write world" on world for update to anon using (true);
