-- Teshe Social Connect: YouTube subscribe campaigns
-- User ids are stored as text so they work with any login system.

create table if not exists user_channels (
  user_id text primary key,
  channel_id text not null,
  channel_title text,
  code text not null,
  verified boolean not null default false,
  created_at timestamptz not null default now()
);
create unique index if not exists user_channels_verified_channel
  on user_channels(channel_id) where verified;

create table if not exists campaigns (
  id uuid primary key default gen_random_uuid(),
  creator_id text not null,
  channel_id text not null,
  channel_title text,
  reward numeric(12,2) not null check (reward > 0),
  budget numeric(12,2) not null check (budget >= reward),
  remaining numeric(12,2) not null default 0 check (remaining >= 0),
  status text not null default 'pending_deposit',
  created_at timestamptz not null default now()
);

create table if not exists deposits (
  id uuid primary key default gen_random_uuid(),
  creator_id text not null,
  campaign_id uuid not null references campaigns(id) on delete cascade,
  amount numeric(12,2) not null,
  reference text not null unique,
  status text not null default 'pending',
  created_at timestamptz not null default now()
);

create table if not exists claims (
  id uuid primary key default gen_random_uuid(),
  campaign_id uuid not null references campaigns(id) on delete cascade,
  user_id text not null,
  user_channel_id text not null,
  reward numeric(12,2) not null,
  user_amount numeric(12,2) not null,
  status text not null default 'pending_hold',
  claimed_at timestamptz not null default now(),
  release_at timestamptz not null,
  unique (campaign_id, user_id),
  unique (campaign_id, user_channel_id)
);

create table if not exists wallets (
  user_id text primary key,
  balance numeric(12,2) not null default 0 check (balance >= 0),
  pending numeric(12,2) not null default 0 check (pending >= 0)
);

create table if not exists wallet_tx (
  id bigint generated always as identity primary key,
  user_id text not null,
  amount numeric(12,2) not null,
  type text not null,
  ref text,
  created_at timestamptz not null default now()
);

alter table user_channels enable row level security;
alter table campaigns     enable row level security;
alter table deposits      enable row level security;
alter table claims        enable row level security;
alter table wallets       enable row level security;
alter table wallet_tx     enable row level security;

create or replace function activate_deposit(p_deposit uuid)
returns void language plpgsql security definer as $$
declare d deposits%rowtype;
begin
  update deposits set status = 'approved'
    where id = p_deposit and status = 'pending'
    returning * into d;
  if d.id is null then raise exception 'deposit_not_pending'; end if;
  update campaigns
    set status = 'active', remaining = remaining + d.amount
    where id = d.campaign_id;
end $$;

create or replace function reserve_claim(
  p_campaign uuid, p_user text, p_channel text, p_hold_days int, p_fee_rate numeric
) returns void language plpgsql security definer as $$
declare v_reward numeric; v_user_amount numeric;
begin
  update campaigns set remaining = remaining - reward
    where id = p_campaign and status = 'active' and remaining >= reward
    returning reward into v_reward;
  if v_reward is null then raise exception 'campaign_empty'; end if;

  v_user_amount := round(v_reward * (1 - p_fee_rate), 2);

  begin
    insert into claims(campaign_id, user_id, user_channel_id, reward, user_amount, release_at)
    values (p_campaign, p_user, p_channel, v_reward, v_user_amount,
            now() + make_interval(days => p_hold_days));
  exception when unique_violation then
    raise exception 'already_claimed';
  end;

  insert into wallets(user_id, pending) values (p_user, v_user_amount)
    on conflict (user_id) do update set pending = wallets.pending + excluded.pending;
  insert into wallet_tx(user_id, amount, type, ref)
    values (p_user, v_user_amount, 'pending_reward', p_campaign::text);

  update campaigns set status = 'finished'
    where id = p_campaign and remaining < reward;
end $$;

create or replace function release_claim(p_claim uuid, p_ok boolean)
returns void language plpgsql security definer as $$
declare c claims%rowtype;
begin
  update claims set status = case when p_ok then 'approved' else 'rejected' end
    where id = p_claim and status = 'pending_hold'
    returning * into c;
  if c.id is null then return; end if;

  if p_ok then
    update wallets set pending = pending - c.user_amount,
                       balance = balance + c.user_amount
      where user_id = c.user_id;
    insert into wallet_tx(user_id, amount, type, ref)
      values (c.user_id, c.user_amount, 'reward', c.campaign_id::text);
  else
    update wallets set pending = pending - c.user_amount where user_id = c.user_id;
    update campaigns
      set remaining = remaining + c.reward,
          status = case when status = 'finished' then 'active' else status end
      where id = c.campaign_id;
    insert into wallet_tx(user_id, amount, type, ref)
      values (c.user_id, -c.user_amount, 'reward_cancelled', c.campaign_id::text);
  end if;
end $$;

revoke execute on function activate_deposit(uuid) from public, anon, authenticated;
revoke execute on function reserve_claim(uuid, text, text, int, numeric) from public, anon, authenticated;
revoke execute on function release_claim(uuid, boolean) from public, anon, authenticated;
