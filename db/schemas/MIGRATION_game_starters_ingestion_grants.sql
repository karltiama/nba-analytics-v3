-- M.0B: least-privilege grants for insert-only starters recovery.
-- PREPARED ONLY. Do not apply until a separate production approval names this file.
--
-- Role: court_context_ingestion. Terraform requires this login for nightly-bdl-updater and
-- scoreboard (infra/lambda.tf, infra/scoreboard.tf preconditions). court_context_ingest is a
-- different, prepared-only role and gets nothing here.
--
-- What recovery runs as this role (lib/postgame/starters-recovery.ts):
--   SELECT analytics.games                     candidate selection
--   SELECT analytics.player_provider_ids       canonical identity bridges
--   SELECT analytics.players                   canonical identity projections
--   SELECT, INSERT analytics.game_starters     batch preflight, in-transaction recount, insert
--   pg_advisory_xact_lock, pg_database_size    no table privilege needed
-- Foreign-key checks on game_starters (games, teams, players) run as the table owner, so the
-- role needs no SELECT or REFERENCES on analytics.teams.
--
-- Not granted: UPDATE, DELETE, TRUNCATE (table or column level). Recovery never replaces rows;
-- a partial or conflicting game fails closed for manual review.
--
-- Effective privileges, not just grants: the preflight refuses if the role is privileged or is
-- a member of any other role (SET ROLE would reach privileges these checks cannot see). The
-- post-check uses has_table_privilege / has_any_column_privilege (which include PUBLIC and
-- ownership) and also reads the table ACL for a PUBLIC write grant.
--
-- The website role is not modified. The post-check only asserts it is still SELECT-only.
-- Apply with psql on a direct or session connection (not the transaction pooler):
--   psql -v ON_ERROR_STOP=1 -f db/schemas/MIGRATION_game_starters_ingestion_grants.sql
-- Re-running is safe. Rollback: revoke select, insert on analytics.game_starters from
-- court_context_ingestion. Leave the other SELECTs (shared with the odds and injury writers).

begin;

do $pre$
declare
  r record;
begin
  select oid, rolsuper, rolbypassrls, rolcreaterole, rolcreatedb
    into r
    from pg_roles
   where rolname = 'court_context_ingestion';
  if not found then
    raise exception 'court_context_ingestion does not exist';
  end if;
  if r.rolsuper or r.rolbypassrls or r.rolcreaterole or r.rolcreatedb then
    raise exception 'court_context_ingestion has privileged attributes; refusing to grant';
  end if;
  if exists (select 1 from pg_auth_members m where m.member = r.oid) then
    raise exception 'court_context_ingestion is a member of another role; effective privileges cannot be bounded';
  end if;
  if not exists (select 1 from pg_roles where rolname = 'court_context_website') then
    raise exception 'court_context_website does not exist';
  end if;
  if (select relowner from pg_class where oid = 'analytics.game_starters'::regclass) = r.oid then
    raise exception 'court_context_ingestion owns analytics.game_starters; ownership implies every privilege';
  end if;
end
$pre$;

grant usage on schema analytics to court_context_ingestion;

grant select on table analytics.games to court_context_ingestion;
grant select on table analytics.players to court_context_ingestion;
grant select on table analytics.player_provider_ids to court_context_ingestion;

grant select, insert on table analytics.game_starters to court_context_ingestion;
-- Table-level REVOKE also removes the matching column-level privileges on every column.
revoke update, delete, truncate, references, trigger on table analytics.game_starters from court_context_ingestion;

do $post$
begin
  if not has_table_privilege('court_context_ingestion', 'analytics.game_starters', 'SELECT')
     or not has_table_privilege('court_context_ingestion', 'analytics.game_starters', 'INSERT') then
    raise exception 'court_context_ingestion cannot read and insert analytics.game_starters';
  end if;
  if has_table_privilege('court_context_ingestion', 'analytics.game_starters', 'UPDATE')
     or has_any_column_privilege('court_context_ingestion', 'analytics.game_starters', 'UPDATE')
     or has_table_privilege('court_context_ingestion', 'analytics.game_starters', 'DELETE')
     or has_table_privilege('court_context_ingestion', 'analytics.game_starters', 'TRUNCATE') then
    raise exception 'court_context_ingestion can still change existing starter rows';
  end if;
  if exists (
    select 1
      from pg_class c, aclexplode(coalesce(c.relacl, acldefault('r', c.relowner))) a
     where c.oid = 'analytics.game_starters'::regclass
       and a.grantee = 0
       and a.privilege_type in ('INSERT', 'UPDATE', 'DELETE', 'TRUNCATE')
  ) then
    raise exception 'PUBLIC holds a write privilege on analytics.game_starters';
  end if;
  if has_table_privilege('court_context_website', 'analytics.game_starters', 'INSERT')
     or has_any_column_privilege('court_context_website', 'analytics.game_starters', 'INSERT')
     or has_table_privilege('court_context_website', 'analytics.game_starters', 'UPDATE')
     or has_any_column_privilege('court_context_website', 'analytics.game_starters', 'UPDATE')
     or has_table_privilege('court_context_website', 'analytics.game_starters', 'DELETE')
     or has_table_privilege('court_context_website', 'analytics.game_starters', 'TRUNCATE')
     or not has_table_privilege('court_context_website', 'analytics.game_starters', 'SELECT') then
    raise exception 'court_context_website is not SELECT-only on analytics.game_starters';
  end if;
end
$post$;

commit;
