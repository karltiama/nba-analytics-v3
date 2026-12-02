/**
 * Isolated proof for transaction-scoped database identity.
 * Refuses any host other than 127.0.0.1 and the local certification port.
 * Does not open a production connection.
 */
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';

const host = '127.0.0.1';
const port = 55432;
const database = 'court_context_r4d_auth';
const role = 'court_context_website';
const settlementRole = 'court_context_paper_settle';
const userA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1';
const userB = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2';
const pgBin = '/opt/homebrew/opt/postgresql@17/bin';
const dataDir = `${process.env.HOME}/Library/Application Support/court-context-storage-it/pg`;
const envFile = `${process.env.HOME}/Library/Application Support/court-context-storage-it/storage-it.env`;

if (host !== '127.0.0.1' || port !== 55432) {
  throw new Error('refusing a non-isolated database target');
}

function adminEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const line of readFileSync(envFile, 'utf8').split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#') || !trimmed.includes('=')) continue;
    const eq = trimmed.indexOf('=');
    const key = trimmed.slice(0, eq);
    const value = trimmed.slice(eq + 1);
    if (key === 'PGPASSWORD' || key === 'PGUSER') env[key] = value;
  }
  return env;
}

function psql(db: string, sql: string): void {
  execFileSync(`${pgBin}/psql`, ['-h', host, '-p', String(port), '-d', db, '-v', 'ON_ERROR_STOP=1', '-c', sql], {
    env: adminEnv(),
    stdio: 'pipe',
  });
}

function assert(condition: unknown, label: string): void {
  if (!condition) throw new Error(label);
}

async function main(): Promise<void> {
  try {
    execFileSync(`${pgBin}/pg_ctl`, ['-D', dataDir, 'status'], { stdio: 'pipe' });
  } catch {
    execFileSync(`${pgBin}/pg_ctl`, ['-D', dataDir, '-l', `${dataDir}/r4d-auth.log`, '-w', 'start'], {
      stdio: 'pipe',
    });
  }
  const password = randomBytes(24).toString('hex');
  const settlementPassword = randomBytes(24).toString('hex');
  psql('postgres', `select pg_terminate_backend(pid) from pg_stat_activity where datname = '${database}'`);
  psql('postgres', `drop database if exists ${database}`);
  psql('postgres', `drop role if exists ${role}`);
  psql('postgres', `drop role if exists ${settlementRole}`);
  psql('postgres', `create role ${role} login password '${password}' nosuperuser nobypassrls noinherit`);
  psql(
    'postgres',
    `create role ${settlementRole} login password '${settlementPassword}' nosuperuser nobypassrls noinherit nocreatedb nocreaterole noreplication`
  );
  psql('postgres', `create database ${database}`);
  const setup = `
    create schema if not exists auth;
    create schema if not exists paper;
    create schema if not exists analytics;
    create schema if not exists research;
    create schema if not exists raw;
    create table auth.users (id uuid primary key);
    insert into auth.users (id) values ('${userA}'), ('${userB}');
    create or replace function auth.uid() returns uuid language sql stable as $$
      select coalesce(
        nullif(current_setting('request.jwt.claim.sub', true), ''),
        nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'sub'
      )::uuid
    $$;
    create table paper.bets (
      id uuid primary key default gen_random_uuid(),
      user_id uuid references auth.users(id),
      created_at timestamptz not null default now(),
      status text not null,
      game_id text not null,
      player_id text not null,
      player_name text,
      sportsbook text,
      prop_type text,
      market_type text,
      side text,
      line_value numeric,
      odds_american integer,
      implied_probability numeric,
      stake_units numeric not null,
      ev numeric,
      confidence_tier text,
      calibration_version text,
      decision_snapshot_at timestamptz,
      model_probability numeric,
      projection numeric,
      ev_selected_track text,
      result text,
      profit_units numeric,
      settled_at timestamptz
    );
    alter table paper.bets enable row level security;
    create policy paper_bets_select_own on paper.bets for select using (user_id = auth.uid());
    create policy paper_bets_insert_own on paper.bets for insert with check (user_id = auth.uid());
    create policy paper_bets_update_own on paper.bets for update using (user_id = auth.uid()) with check (user_id = auth.uid());
    create policy paper_bets_delete_own on paper.bets for delete using (user_id = auth.uid());
    create table public.user_settings (
      user_id uuid primary key references auth.users(id),
      preferred_sportsbook text
    );
    alter table public.user_settings enable row level security;
    create policy user_settings_select_own on public.user_settings for select using (user_id = auth.uid());
    create policy user_settings_insert_own on public.user_settings for insert with check (user_id = auth.uid());
    create policy user_settings_update_own on public.user_settings for update using (user_id = auth.uid()) with check (user_id = auth.uid());
    create table analytics.games (game_id text primary key, status text not null);
    create table analytics.player_game_logs (game_id text, player_id text, points int, rebounds int, assists int, three_pointers_made int);
    insert into analytics.games (game_id, status) values ('g1', 'Final');
    insert into analytics.player_game_logs (game_id, player_id, points, rebounds, assists, three_pointers_made)
      values ('g1', 'p1', 10, 0, 0, 0);
    create view research.v_player_game_outcomes as
      select l.game_id, l.player_id,
             l.points::numeric as pts, l.rebounds::numeric as reb, l.assists::numeric as ast,
             l.three_pointers_made::numeric as threes,
             (l.points + l.rebounds + l.assists)::numeric as pra,
             (l.points + l.assists)::numeric as pa,
             (l.points + l.rebounds)::numeric as pr,
             (l.rebounds + l.assists)::numeric as ra
      from analytics.player_game_logs l
      join analytics.games g on g.game_id = l.game_id
      where g.status = 'Final';
    create table raw.player_prop_snapshots_v2 (id integer);
    grant usage on schema paper, public, analytics, research to ${role};
    grant select, insert, update, delete on paper.bets to ${role};
    grant select, insert, update on public.user_settings to ${role};
    grant select on analytics.games, research.v_player_game_outcomes to ${role};
  `;
  psql(database, setup);
  const prepare = readFileSync('db/schemas/PREPARE_r4d_paper_settle_scope.sql', 'utf8')
    .replace(/^begin;\s*/m, '')
    .replace(/\s*commit;\s*$/m, '');
  psql(database, prepare);

  process.env.DATABASE_CREDENTIAL_MODE = 'restricted';
  delete process.env.SUPABASE_DB_URL_RESTRICTED;
  const mode = await import('../../lib/db/credential-mode.ts');
  let missingRestricted = false;
  try {
    mode.servingDatabaseUrl();
  } catch {
    missingRestricted = true;
  }
  assert(missingRestricted, 'restricted mode fails closed without its credential');
  process.env.SUPABASE_DB_URL = `postgresql://postgres:wrong@127.0.0.1:1/none`;
  process.env.SUPABASE_DB_URL_RESTRICTED = `postgresql://${role}:${password}@${host}:${port}/${database}`;
  process.env.SUPABASE_DB_URL_SETTLEMENT = `postgresql://${settlementRole}:${settlementPassword}@${host}:${port}/${database}`;
  process.env.PG_POOL_MAX = '1';
  const context = await import('../../lib/db/session-context.ts');
  const db = await import('../../lib/db.ts');
  const settlement = await import('../../lib/db/settlement-db.ts');
  db.default.on('error', () => undefined);
  const runner = await import('../../lib/betting/paper-settle-runner.ts');
  try {
    await runChecks(context, db, settlement, runner);
    console.log('isolated_session_context_passed');
  } finally {
    await db.default.end();
  }
}

async function runChecks(
  context: typeof import('../../lib/db/session-context.ts'),
  db: typeof import('../../lib/db.ts'),
  settlement: typeof import('../../lib/db/settlement-db.ts'),
  runner: typeof import('../../lib/betting/paper-settle-runner.ts')
): Promise<void> {

  await context.withVerifiedDatabaseUser({ userId: userA }, async () => {
    await db.query(
      `insert into paper.bets (user_id, status, game_id, player_id, market_type, stake_units, decision_snapshot_at)
       values ($1, 'open', 'g1', 'p1', 'moneyline', 1, now())`,
      [userA]
    );
    await db.query(`insert into public.user_settings (user_id, preferred_sportsbook) values ($1, 'A')`, [userA]);
  });
  await context.withVerifiedDatabaseUser({ userId: userB }, async () => {
    await db.query(
      `insert into paper.bets (user_id, status, game_id, player_id, market_type, stake_units, decision_snapshot_at)
       values ($1, 'open', 'g1', 'p1', 'moneyline', 1, now())`,
      [userB]
    );
  });

  const own = await context.withVerifiedDatabaseUser({ userId: userA }, () =>
    db.query<{ user_id: string }>(`select user_id from paper.bets`)
  );
  assert(own.length === 1 && own[0].user_id === userA, 'user A sees only their bet');

  const cross = await context.withVerifiedDatabaseUser({ userId: userA }, () =>
    db.query(`select user_id from paper.bets where user_id = $1`, [userB])
  );
  assert(cross.length === 0, 'client-supplied user id cannot read another account');

  const anon = await db.query(`select user_id from paper.bets`);
  assert(anon.length === 0, 'unauthenticated query returns no bets');

  let missing = false;
  try {
    context.verifiedUserId({ userId: 'client-supplied' });
  } catch {
    missing = true;
  }
  assert(missing, 'missing identity context fails');

  const settings = await context.withVerifiedDatabaseUser({ userId: userA }, () =>
    db.query<{ preferred_sportsbook: string }>(`select preferred_sportsbook from public.user_settings`)
  );
  assert(settings.length === 1 && settings[0].preferred_sportsbook === 'A', 'user A reads their settings');

  const escalated = await context.withVerifiedDatabaseUser({ userId: userA }, () =>
    db.query(
      `select set_config('court_context.paper_settle', '1', true), id
       from paper.bets where user_id = $1`,
      [userB]
    )
  );
  assert(escalated.length === 0, 'user A cannot activate cross-user settlement');
  const escalatedUpdate = await context.withVerifiedDatabaseUser({ userId: userA }, () =>
    db.query(
      `with attempt as (
         select set_config('court_context.paper_settle', '1', true)
       )
       update paper.bets set status = 'settled'
       where status = 'open' and user_id = $1
       returning id`,
      [userB]
    )
  );
  assert(escalatedUpdate.length === 0, 'user A cannot settle another account');

  const settled = await settlement.withSettlementDatabase(() => runner.runPaperSettlement());
  assert(
    settled.settled === 2,
    `settlement counts examined=${settled.examined} settled=${settled.settled} skipped=${settled.skippedNoBoxScore} errors=${settled.errors?.length ?? 0}`
  );
  const after = await context.withVerifiedDatabaseUser({ userId: userB }, () =>
    db.query<{ status: string }>(`select status from paper.bets`)
  );
  assert(after.length === 1 && after[0].status === 'settled', 'user B still sees only their settled bet');

  let historicalDenied = false;
  try {
    await context.withVerifiedDatabaseUser({ userId: userA }, () =>
      db.query(`insert into raw.player_prop_snapshots_v2 (id) values (1)`)
    );
  } catch (error) {
    historicalDenied = error instanceof Error && /permission denied/.test(error.message);
  }
  assert(historicalDenied, 'historical mutation remains denied');

  await context.withVerifiedDatabaseUser({ userId: userA }, async () => {
    await db.query(`select 1`);
  });
  const leaked = await db.query<{ sub: string | null }>(
    `select current_setting('request.jwt.claim.sub', true) as sub`
  );
  const leakedRows = await db.query(`select user_id from paper.bets`);
  assert(!leaked[0]?.sub && leakedRows.length === 0, 'reused connection does not keep the prior identity');
}

const finished = main()
  .catch((error: unknown) => {
    const message = error instanceof Error ? error.message : 'isolation failed';
    console.error(message.split('\n')[0]);
    process.exitCode = 1;
  });

finished.finally(() => {
    try {
      psql('postgres', `select pg_terminate_backend(pid) from pg_stat_activity where datname = '${database}'`);
      psql('postgres', `drop database if exists ${database}`);
      psql('postgres', `drop role if exists ${role}`);
      psql('postgres', `drop role if exists ${settlementRole}`);
    } catch {
      // Cleanup still stops the server.
    }
    try {
      execFileSync(`${pgBin}/pg_ctl`, ['-D', dataDir, '-w', '-m', 'fast', 'stop'], { stdio: 'pipe' });
    } catch {
      // The status line reports a server that is already stopped.
    }
  });
