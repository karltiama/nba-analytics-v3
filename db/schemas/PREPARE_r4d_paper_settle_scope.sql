-- Settlement authority is the court_context_paper_settle role.
-- A session setting cannot grant this access, and court_context_website is not a member.
-- The role is NOSUPERUSER NOBYPASSRLS. Do not grant it to the website role.
-- Password is applied from a private operator file, not from this statement.

begin;

do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'court_context_paper_settle') then
    create role court_context_paper_settle
      login nosuperuser nobypassrls noinherit nocreatedb nocreaterole noreplication;
  end if;
  if exists (
    select 1
    from pg_roles
    where rolname = 'court_context_paper_settle'
      and (rolsuper or rolbypassrls or rolcreatedb or rolcreaterole)
  ) then
    raise exception 'settlement role is not restricted';
  end if;
  if exists (
    select 1
    from pg_auth_members membership
    join pg_roles granted on granted.oid = membership.roleid
    join pg_roles member on member.oid = membership.member
    where granted.rolname = 'court_context_paper_settle'
      and member.rolname = 'court_context_website'
  ) then
    raise exception 'website role can assume settlement';
  end if;
end
$$;

create or replace function paper.preserve_bet_owner()
returns trigger
language plpgsql
as $$
begin
  if new.user_id is distinct from old.user_id then
    raise exception 'paper bet owner is immutable';
  end if;
  return new;
end
$$;

drop trigger if exists paper_bets_preserve_owner on paper.bets;
create trigger paper_bets_preserve_owner
  before update on paper.bets
  for each row execute function paper.preserve_bet_owner();

drop policy if exists paper_bets_settle_select on paper.bets;
drop policy if exists paper_bets_settle_update on paper.bets;

create policy paper_bets_settle_select
on paper.bets
for select
to court_context_paper_settle
using (status in ('open', 'settled'));

create policy paper_bets_settle_update
on paper.bets
for update
to court_context_paper_settle
using (status = 'open')
with check (status = 'settled');

grant usage on schema paper, analytics, research to court_context_paper_settle;
grant select, update on paper.bets to court_context_paper_settle;
grant select on analytics.games, analytics.player_game_logs, research.v_player_game_outcomes to court_context_paper_settle;

commit;
