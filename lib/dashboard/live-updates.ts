/**
 * Live updates feed for the dashboard: injury status changes and DraftKings line
 * moves for one Eastern date's games, newest first.
 * Pure helpers only. The SQL reads live in live-updates-db.ts.
 */

export const LIVE_UPDATES_DATE = /^\d{4}-\d{2}-\d{2}$/;
export const LIVE_UPDATES_CACHE_CONTROL = 'no-store';
export const LIVE_UPDATES_LIMIT = 100;
/** An update this recent is marked New. */
export const LIVE_UPDATE_NEW_MS = 60 * 60 * 1000;
/** Moneyline moves smaller than this (in American odds points) are left out when spread and total held. */
export const MONEYLINE_MIN_MOVE = 20;
/** A rotation player averages at least this many minutes over their last ROTATION_GAMES games played. */
export const ROTATION_MIN_MINUTES = 15;
export const ROTATION_GAMES = 10;

const REMOVED_FROM_REPORT = 'removedfromreport';
const COLLECTION_GAP_EXIT = 'absentaftercollectiongap';

export type LiveUpdateKind = 'injury' | 'line';
export type LiveUpdateTone = 'out' | 'doubtful' | 'questionable' | 'available' | 'line';

export type LiveUpdate = {
  id: string;
  kind: LiveUpdateKind;
  tone: LiveUpdateTone;
  /** ISO instant of the snapshot that recorded the change. */
  at: string;
  gameId: string;
  /** "BKN @ CHI" */
  gameLabel: string;
  title: string;
  detail: string | null;
  /** False for injury updates on players outside the rotation. Line moves are always true. */
  rotation: boolean;
};

export type LiveUpdatesResponse = {
  date: string;
  asOf: string;
  updates: LiveUpdate[];
};

export type SlateGameRow = {
  game_id: string;
  home_team_id: string;
  away_team_id: string;
  home_abbr: string;
  away_abbr: string;
};

export type InjuryHistoryRow = {
  id: string | number;
  player_id: string;
  full_name: string | null;
  team_id: string | null;
  status: string | null;
  prev_status: string | null;
  has_prev: boolean | null;
  description: string | null;
  snapshot_at: string | Date;
};

export type RecentMinutesRow = {
  player_id: string;
  minutes: string | null;
};

export type OddsHistoryRow = {
  game_id: string;
  snapshot_at: string | Date;
  home_spread: unknown;
  total: unknown;
  home_moneyline: unknown;
  away_moneyline: unknown;
  prev_home_spread: unknown;
  prev_total: unknown;
  prev_home_moneyline: unknown;
  prev_away_moneyline: unknown;
};

function iso(value: string | Date): string | null {
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function num(value: unknown): number | null {
  if (value == null || value === '') return null;
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) ? n : null;
}

function statusKey(status: string | null | undefined): string {
  return (status ?? '').replace(/[\s_-]/g, '').toLowerCase();
}

/** Display label for a stored injury status. Null for "not listed". */
export function injuryStatusLabel(status: string | null | undefined): string | null {
  const key = statusKey(status);
  if (!key || key === REMOVED_FROM_REPORT) return null;
  if (key.startsWith('out')) return 'Out';
  if (key.startsWith('doubtful')) return 'Doubtful';
  if (key.startsWith('questionable')) return 'Questionable';
  if (key.startsWith('daytoday')) return 'Day-to-day';
  if (key.startsWith('probable')) return 'Probable';
  if (key.startsWith('available') || key.startsWith('active')) return 'Available';
  return (status ?? '').trim() || null;
}

export function injuryTone(status: string | null | undefined): LiveUpdateTone {
  const label = injuryStatusLabel(status);
  if (label === 'Out') return 'out';
  if (label === 'Doubtful') return 'doubtful';
  if (label === 'Questionable' || label === 'Day-to-day') return 'questionable';
  return 'available';
}

/** Index each team to the game it plays on the slate. */
export function slateTeamIndex(games: readonly SlateGameRow[]): Map<string, { gameId: string; gameLabel: string; abbr: string }> {
  const index = new Map<string, { gameId: string; gameLabel: string; abbr: string }>();
  for (const game of games) {
    const gameLabel = `${game.away_abbr} @ ${game.home_abbr}`;
    index.set(game.home_team_id, { gameId: game.game_id, gameLabel, abbr: game.home_abbr });
    index.set(game.away_team_id, { gameId: game.game_id, gameLabel, abbr: game.away_abbr });
  }
  return index;
}

function shortDescription(description: string | null): string | null {
  const text = (description ?? '').replace(/\s+/g, ' ').trim();
  if (!text) return null;
  return text.length > 90 ? `${text.slice(0, 89).trimEnd()}…` : text;
}

/** G League two-way and assignment entries never matter for an NBA bet. */
export function isGLeagueEntry(description: string | null | undefined): boolean {
  return /\bg[- ]?league\b|\btwo[- ]?way\b|\bon assignment\b/i.test(description ?? '');
}

/** Parse "MM:SS" or decimal minutes. Null when unreadable. */
export function parseLogMinutes(value: string | null | undefined): number | null {
  const text = (value ?? '').trim();
  if (!text) return null;
  const mmss = /^(\d{1,3}):([0-5]\d)$/.exec(text);
  if (mmss) return Number(mmss[1]) + Number(mmss[2]) / 60;
  if (/^\d{1,3}(\.\d+)?$/.test(text)) return Number(text);
  return null;
}

/**
 * Average minutes per player over the rows given (the SQL returns at most
 * ROTATION_GAMES most recent games played). Games with zero minutes are ignored.
 */
export function averageRecentMinutes(rows: readonly RecentMinutesRow[]): Map<string, number> {
  const totals = new Map<string, { sum: number; games: number }>();
  for (const row of rows) {
    const minutes = parseLogMinutes(row.minutes);
    if (minutes == null || minutes <= 0) continue;
    const entry = totals.get(row.player_id) ?? { sum: 0, games: 0 };
    entry.sum += minutes;
    entry.games += 1;
    totals.set(row.player_id, entry);
  }
  const averages = new Map<string, number>();
  for (const [playerId, { sum, games }] of totals) averages.set(playerId, sum / games);
  return averages;
}

function chainTitle(name: string, chain: Array<string | null>): string {
  const last = chain[chain.length - 1];
  if (chain.length === 2 && chain[0] == null) return `${name}: listed ${last}`;
  if (chain.length === 2 && last == null) return `${name}: off the injury report`;
  return `${name}: ${chain.map((label) => label ?? 'Not listed').join(' → ')}`;
}

/**
 * One update per player per day. Rows are a player's history since midnight ET,
 * each carrying the status before it. Back-and-forth changes merge into one line
 * ("Out → Doubtful → Out"), timed at the latest change. Description-only edits,
 * collection-gap rows and G League entries are left out. Players under
 * ROTATION_MIN_MINUTES in `recentMinutes` are tagged rotation: false.
 */
export function buildInjuryUpdates(
  rows: readonly InjuryHistoryRow[],
  games: readonly SlateGameRow[],
  recentMinutes: ReadonlyMap<string, number> = new Map()
): LiveUpdate[] {
  const teams = slateTeamIndex(games);
  const byPlayer = new Map<string, InjuryHistoryRow[]>();
  for (const row of rows) {
    if (!iso(row.snapshot_at)) continue;
    const list = byPlayer.get(row.player_id) ?? [];
    list.push(row);
    byPlayer.set(row.player_id, list);
  }

  const updates: LiveUpdate[] = [];
  for (const [playerId, list] of byPlayer) {
    list.sort((a, b) => {
      const at = iso(a.snapshot_at)!;
      const bt = iso(b.snapshot_at)!;
      return at === bt ? Number(a.id) - Number(b.id) : at < bt ? -1 : 1;
    });
    const latest = list[list.length - 1];
    if (isGLeagueEntry(latest.description)) continue;
    const team = latest.team_id ? teams.get(latest.team_id) : undefined;
    if (!team) continue;

    const chain: Array<string | null> = [];
    for (const row of list) {
      if (statusKey(row.status) === COLLECTION_GAP_EXIT || statusKey(row.prev_status) === COLLECTION_GAP_EXIT) continue;
      const prev = row.has_prev ? injuryStatusLabel(row.prev_status) : null;
      const next = injuryStatusLabel(row.status);
      if (prev === next) continue;
      if (chain.length === 0) chain.push(prev);
      if (chain[chain.length - 1] !== next) chain.push(next);
    }
    if (chain.length < 2) continue;

    const name = (latest.full_name ?? '').trim() || 'Unknown player';
    const final = chain[chain.length - 1];
    const description = final == null ? null : shortDescription(latest.description);
    const minutes = recentMinutes.get(playerId);
    updates.push({
      id: `injury-${latest.id}`,
      kind: 'injury',
      tone: final == null ? 'available' : injuryTone(latest.status),
      at: iso(latest.snapshot_at)!,
      gameId: team.gameId,
      gameLabel: team.gameLabel,
      title: chainTitle(name, chain),
      detail: description ? `${team.abbr} · ${description}` : team.abbr,
      rotation: minutes != null && minutes >= ROTATION_MIN_MINUTES,
    });
  }
  return updates;
}

/** "−3.5", "+2", "PK". Uses the true minus sign. */
export function formatSpread(value: number): string {
  if (value === 0) return 'PK';
  const abs = Math.abs(value);
  return `${value < 0 ? '−' : '+'}${Number.isInteger(abs) ? abs : abs.toFixed(1)}`;
}

export function formatMoneyline(value: number): string {
  return `${value < 0 ? '−' : '+'}${Math.abs(Math.round(value))}`;
}

function formatTotal(value: number): string {
  return Number.isInteger(value) ? String(value) : value.toFixed(1);
}

/**
 * One update per DraftKings snapshot that moved the spread, the total, or the
 * favorite's moneyline by at least MONEYLINE_MIN_MOVE. Spread is read from the
 * side favored after the move.
 */
export function buildLineUpdates(rows: readonly OddsHistoryRow[], games: readonly SlateGameRow[]): LiveUpdate[] {
  const byId = new Map(games.map((game) => [game.game_id, game]));
  const updates: LiveUpdate[] = [];
  for (const row of rows) {
    const game = byId.get(row.game_id);
    const at = iso(row.snapshot_at);
    if (!game || !at) continue;
    const gameLabel = `${game.away_abbr} @ ${game.home_abbr}`;

    const spread = num(row.home_spread);
    const prevSpread = num(row.prev_home_spread);
    const total = num(row.total);
    const prevTotal = num(row.prev_total);
    const homeMl = num(row.home_moneyline);
    const awayMl = num(row.away_moneyline);
    const prevHomeMl = num(row.prev_home_moneyline);
    const prevAwayMl = num(row.prev_away_moneyline);

    const parts: string[] = [];
    if (spread != null && prevSpread != null && spread !== prevSpread) {
      const homeFavored = spread <= 0;
      const abbr = homeFavored ? game.home_abbr : game.away_abbr;
      const sign = homeFavored ? 1 : -1;
      parts.push(`${abbr} spread ${formatSpread(prevSpread * sign)} → ${formatSpread(spread * sign)}`);
    }
    if (total != null && prevTotal != null && total !== prevTotal) {
      parts.push(`Total ${formatTotal(prevTotal)} → ${formatTotal(total)}`);
    }
    if (parts.length === 0 && homeMl != null && awayMl != null && prevHomeMl != null && prevAwayMl != null) {
      const homeFavored = homeMl <= awayMl;
      const now = homeFavored ? homeMl : awayMl;
      const before = homeFavored ? prevHomeMl : prevAwayMl;
      if (Math.abs(now - before) >= MONEYLINE_MIN_MOVE) {
        parts.push(`${homeFavored ? game.home_abbr : game.away_abbr} moneyline ${formatMoneyline(before)} → ${formatMoneyline(now)}`);
      }
    }
    if (parts.length === 0) continue;

    updates.push({
      id: `line-${row.game_id}-${at}`,
      kind: 'line',
      tone: 'line',
      at,
      gameId: row.game_id,
      gameLabel,
      title: parts[0],
      detail: parts.length > 1 ? `${parts.slice(1).join(' · ')} · DraftKings` : 'DraftKings',
      rotation: true,
    });
  }
  return updates;
}

export function mergeLiveUpdates(...lists: LiveUpdate[][]): LiveUpdate[] {
  return lists
    .flat()
    .sort((a, b) => (a.at === b.at ? a.id.localeCompare(b.id) : a.at < b.at ? 1 : -1))
    .slice(0, LIVE_UPDATES_LIMIT);
}

export function isNewUpdate(update: Pick<LiveUpdate, 'at'>, now: Date): boolean {
  const at = new Date(update.at).getTime();
  return Number.isFinite(at) && now.getTime() - at <= LIVE_UPDATE_NEW_MS && now.getTime() >= at;
}

/** "4:38 PM", in Eastern time. */
export function formatUpdateTime(at: string): string {
  const date = new Date(at);
  if (Number.isNaN(date.getTime())) return '';
  return new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York',
    hour: 'numeric',
    minute: '2-digit',
    hour12: true,
  }).format(date);
}

const TONES: ReadonlySet<LiveUpdateTone> = new Set(['out', 'doubtful', 'questionable', 'available', 'line']);

/** Parse the route's body defensively. Null when the body is not a feed. */
export function liveUpdatesFromResponse(ok: boolean, body: unknown): LiveUpdatesResponse | null {
  if (!ok || !body || typeof body !== 'object') return null;
  const record = body as Record<string, unknown>;
  if (typeof record.date !== 'string' || typeof record.asOf !== 'string' || !Array.isArray(record.updates)) return null;
  const updates: LiveUpdate[] = [];
  for (const item of record.updates) {
    if (!item || typeof item !== 'object') continue;
    const u = item as Record<string, unknown>;
    if (
      typeof u.id !== 'string' ||
      (u.kind !== 'injury' && u.kind !== 'line') ||
      typeof u.tone !== 'string' ||
      !TONES.has(u.tone as LiveUpdateTone) ||
      typeof u.at !== 'string' ||
      typeof u.gameId !== 'string' ||
      typeof u.gameLabel !== 'string' ||
      typeof u.title !== 'string'
    ) {
      continue;
    }
    updates.push({
      id: u.id,
      kind: u.kind,
      tone: u.tone as LiveUpdateTone,
      at: u.at,
      gameId: u.gameId,
      gameLabel: u.gameLabel,
      title: u.title,
      detail: typeof u.detail === 'string' ? u.detail : null,
      rotation: u.rotation !== false,
    });
  }
  return { date: record.date, asOf: record.asOf, updates };
}
