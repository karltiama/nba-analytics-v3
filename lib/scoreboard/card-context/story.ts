/**
 * The one story a pregame card leads with, plus the numbers behind it.
 * Pure rules over stored facts. A line move and an injury are separate facts: the copy never says one
 * caused the other, and nothing here is a pick, a grade, or a projection.
 */

import { etDateFromInstant } from './schedule';

/** A spread that changes favorite has to move at least this far to lead the card. */
export const FLIP_MIN_MOVE = 2;
export const SPREAD_MOVE_MIN = 2.5;
export const TOTAL_MOVE_MIN = 5;
/** Points a game before one player's absence can be the headline. */
export const STAR_PPG = 18;
export const STAR_MIN_GAMES = 5;
/** An Out listing this recent is tonight's news. Older ones are known absences. */
export const RECENT_STATUS_MS = 36 * 60 * 60 * 1000;
export const RANK_TOP = 5;
export const RANK_BOTTOM = 26;

/** Team games needed both with and without the absent player, and for each teammate shown. */
export const AFFECTED_MIN_GAMES = 8;
/** Minutes a game before a missing player is worth a teammate table. */
export const AFFECTED_MIN_STAR_MINUTES = 25;
export const AFFECTED_MIN_MINUTES_GAIN = 3;
export const AFFECTED_MIN_MINUTES_WITHOUT = 12;
export const AFFECTED_MAX_ROWS = 3;
export const MAX_ABSENCES_PER_TEAM = 3;

export type AbsenceStatus = 'Out' | 'Doubtful' | 'Q';

export type StoryAbsence = {
  playerId: string;
  name: string;
  status: AbsenceStatus;
  /** This season with this team. Null before a first game. */
  ppg: number | null;
  mpg: number | null;
  games: number;
  /** When the current status was first recorded, and what it was before. */
  since: string | null;
  previous: AbsenceStatus | null;
  previousSince: string | null;
};

export type LinePoint = { at: string; homeSpread: number | null; total: number | null };
export type TeamForm = { wins: number; losses: number };
export type TeamRanks = { offense: number; defense: number; offensiveRating: number; defensiveRating: number };

export type StorySide = {
  abbr: string;
  nickname: string;
  absences: StoryAbsence[];
  form: TeamForm | null;
  ranks: TeamRanks | null;
  backToBack: boolean;
};

export type StoryKind =
  | 'flip'
  | 'out'
  | 'spread_move'
  | 'total_move'
  | 'rank'
  | 'questionable'
  | 'still_out'
  | 'rest'
  | 'form'
  | 'plain';

export type Story = {
  kind: StoryKind;
  headline: string;
  detail: string;
  /** The player an absence story is about. */
  playerId?: string;
};

export type AffectedRow = {
  playerId: string;
  name: string;
  minutes: [number, number];
  points: [number, number];
  games: [number, number];
};
export type Affected = { player: string; since: string | null; rows: AffectedRow[] };

/** "9 AM", "2:15 PM". Eastern. */
export function etClock(iso: string): string | null {
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return null;
  const clock = at
    .toLocaleTimeString('en-US', { timeZone: 'America/New_York', hour: 'numeric', minute: '2-digit' })
    .replace(':00', '')
    .replace(/\u202f/g, ' ');
  return clock === '12 AM' ? 'midnight' : clock;
}

export function nicknameOf(fullName: string | null | undefined, fallback: string): string {
  const name = (fullName ?? '').trim();
  if (!name) return fallback;
  if (name.endsWith('Trail Blazers')) return 'Trail Blazers';
  return name.split(/\s+/).pop() ?? fallback;
}

function one(value: number): string {
  return value.toFixed(1);
}

function pts(value: number): string {
  return `${value} ${value === 1 ? 'point' : 'points'}`;
}

/** The favorite's side of a spread: "Raptors −3.5". */
function favoriteText(homeSpread: number, away: StorySide, home: StorySide): string {
  if (homeSpread === 0) return 'pick’em';
  return homeSpread < 0 ? `${home.nickname} −${-homeSpread}` : `${away.nickname} −${homeSpread}`;
}

type Move = { open: number; openAt: string; now: number; nowAt: string };

/** First value of the day against the current one, with the time the current value was first seen. */
export function lineMove(path: LinePoint[], key: 'homeSpread' | 'total'): Move | null {
  const points = path
    .filter((p): p is LinePoint => p[key] != null && Number.isFinite(Date.parse(p.at)))
    .sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  if (points.length < 2) return null;
  const first = points[0];
  let reached = points[points.length - 1];
  const now = reached[key] as number;
  for (let i = points.length - 1; i >= 0 && points[i][key] === now; i -= 1) reached = points[i];
  return { open: first[key] as number, openAt: first.at, now, nowAt: reached.at };
}

function isStar(p: StoryAbsence): boolean {
  return p.ppg != null && p.ppg >= STAR_PPG && p.games >= STAR_MIN_GAMES;
}

function isRecent(p: StoryAbsence, now: Date): boolean {
  if (!p.since) return false;
  const age = now.getTime() - Date.parse(p.since);
  return Number.isFinite(age) && age >= 0 && age <= RECENT_STATUS_MS;
}

/** "Questionable at 1 PM, out by 5 PM." Only when both reports are from today. */
function outTimeline(p: StoryAbsence, now: Date): string {
  if (p.previous !== 'Q' && p.previous !== 'Doubtful') return '';
  if (!p.since || !p.previousSince) return '';
  const today = etDateFromInstant(now);
  if (etDateFromInstant(new Date(p.since)) !== today || etDateFromInstant(new Date(p.previousSince)) !== today) return '';
  const was = etClock(p.previousSince);
  const out = etClock(p.since);
  if (!was || !out) return '';
  return ` ${p.previous === 'Q' ? 'Questionable' : 'Doubtful'} at ${was}, out by ${out}.`;
}

function rankFact(offense: StorySide, defense: StorySide): (Story & { weight: number }) | null {
  if (!offense.ranks || !defense.ranks) return null;
  const off = offense.ranks.offense;
  const def = defense.ranks.defense;
  const strength = off <= RANK_TOP && def <= RANK_TOP;
  const mismatch = (off <= RANK_TOP && def >= RANK_BOTTOM) || (off >= RANK_BOTTOM && def <= RANK_TOP);
  if (!strength && !mismatch) return null;
  return {
    kind: 'rank',
    headline: `No. ${off} offense vs No. ${def} defense`,
    detail: `The ${offense.nickname} score ${one(offense.ranks.offensiveRating)} per 100 possessions. The ${defense.nickname} allow ${one(defense.ranks.defensiveRating)}.`,
    weight: strength ? off + def : 31 - Math.abs(off - def),
  };
}

/** Every fact that clears its threshold, strongest first. The last one always exists. */
export function storyFacts(input: { away: StorySide; home: StorySide; line: LinePoint[]; now: Date }): Story[] {
  const { away, home, now } = input;
  const facts: Story[] = [];
  const spread = lineMove(input.line, 'homeSpread');
  const total = lineMove(input.line, 'total');
  const stars = [...away.absences, ...home.absences].filter(isStar).sort((a, b) => (b.ppg ?? 0) - (a.ppg ?? 0));

  const spreadText = spread
    ? `${favoriteText(spread.open, away, home)} at ${etClock(spread.openAt)}, ${favoriteText(spread.now, away, home)} by ${etClock(spread.nowAt)}.`
    : '';
  const moved = spread ? Math.abs(spread.now - spread.open) : 0;
  const flipped = spread != null && spread.open * spread.now < 0 && moved >= FLIP_MIN_MOVE;
  const spreadSide = spread && spread.now < spread.open ? home : away;
  if (flipped) facts.push({ kind: 'flip', headline: `The line flipped to the ${spreadSide.nickname}`, detail: spreadText });

  for (const p of stars) {
    if (p.status !== 'Out' || !isRecent(p, now)) continue;
    facts.push({ kind: 'out', playerId: p.playerId, headline: `${p.name} is out`, detail: `${p.name} averages ${one(p.ppg as number)} points.${outTimeline(p, now)}` });
  }
  if (!flipped && moved >= SPREAD_MOVE_MIN) {
    facts.push({ kind: 'spread_move', headline: `The line moved ${pts(moved)} toward the ${spreadSide.nickname}`, detail: spreadText });
  }
  if (total && Math.abs(total.now - total.open) >= TOTAL_MOVE_MIN) {
    const size = Math.abs(total.now - total.open);
    facts.push({
      kind: 'total_move',
      headline: `The total ${total.now < total.open ? 'dropped' : 'rose'} ${pts(size)}`,
      detail: `It was ${total.open} at ${etClock(total.openAt)} and ${total.now} by ${etClock(total.nowAt)}.`,
    });
  }
  const ranks = [rankFact(away, home), rankFact(home, away)]
    .filter((f): f is Story & { weight: number } => f != null)
    .sort((a, b) => a.weight - b.weight)[0];
  if (ranks) facts.push({ kind: ranks.kind, headline: ranks.headline, detail: ranks.detail });

  for (const p of stars) {
    if (p.status === 'Out') continue;
    const word = p.status === 'Q' ? 'questionable' : 'doubtful';
    facts.push({ kind: 'questionable', headline: `${p.name} is ${word}`, detail: `${p.name}, at ${one(p.ppg as number)} points a game, is ${word}.` });
  }
  for (const p of stars) {
    if (p.status !== 'Out' || isRecent(p, now)) continue;
    facts.push({ kind: 'still_out', playerId: p.playerId, headline: `${p.name} is still out`, detail: `${p.name} averaged ${one(p.ppg as number)} points in ${p.games} games.` });
  }
  if (away.backToBack !== home.backToBack) {
    const tired = away.backToBack ? away : home;
    facts.push({ kind: 'rest', headline: `The ${tired.nickname} played last night`, detail: `The ${tired.nickname} are on the second night of a back-to-back.` });
  }
  for (const side of [away, home]) {
    if (!side.form || side.form.wins + side.form.losses !== 5) continue;
    if (side.form.wins !== 5 && side.form.losses !== 5) continue;
    const streak = `The ${side.nickname} have ${side.form.wins === 5 ? 'won' : 'lost'} five straight`;
    facts.push({
      kind: 'form',
      headline: streak,
      detail: side.ranks
        ? `${streak}. They rank No. ${side.ranks.offense} on offense and No. ${side.ranks.defense} on defense this season.`
        : `${streak}.`,
    });
  }
  const ratings =
    away.ranks && home.ranks
      ? `Per 100 possessions, the ${away.nickname} score ${one(away.ranks.offensiveRating)} and the ${home.nickname} score ${one(home.ranks.offensiveRating)}.`
      : 'No large line move or key injury change so far today.';
  facts.push({ kind: 'plain', headline: `${away.nickname} at ${home.nickname}`, detail: ratings });
  return facts;
}

/** The strongest fact as the headline, with one other fact after it. */
export function buildStory(input: { away: StorySide; home: StorySide; line: LinePoint[]; now: Date }): Story {
  const [lead, ...rest] = storyFacts(input);
  const second = rest.find((fact) => fact.kind !== 'plain');
  if (lead.kind === 'form') return { ...lead, detail: lead.detail.replace(`${lead.headline}. `, '') };
  return { ...lead, detail: second ? `${lead.detail} ${second.detail}` : lead.detail };
}

/** Most points a game first. Players without a game this season come last. */
export function sortAbsences(absences: StoryAbsence[]): StoryAbsence[] {
  return [...absences].sort((a, b) => (b.ppg ?? -1) - (a.ppg ?? -1) || a.name.localeCompare(b.name));
}

export type TeamLog = { gameId: string; playerId: string; name: string; minutes: number; points: number };

function mean(values: number[]): number {
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

/**
 * Teammates who play more when this player sits. Null unless the team has AFFECTED_MIN_GAMES both with
 * and without him, and each teammate shown has that many in both groups too. Games before his first
 * appearance for the team do not count as "without".
 */
export function affectedTeammates(input: {
  absent: StoryAbsence;
  /** This team's final games this season, oldest first. */
  gameIds: string[];
  logs: TeamLog[];
  unavailable: ReadonlySet<string>;
}): Affected | null {
  const { absent } = input;
  if (absent.status !== 'Out' || absent.mpg == null || absent.mpg < AFFECTED_MIN_STAR_MINUTES) return null;
  const played = new Set(
    input.logs.filter((log) => log.playerId === absent.playerId && log.minutes > 0).map((log) => log.gameId)
  );
  const first = input.gameIds.findIndex((id) => played.has(id));
  if (first < 0) return null;
  const window = input.gameIds.slice(first);
  const without = new Set(window.filter((id) => !played.has(id)));
  if (played.size < AFFECTED_MIN_GAMES || without.size < AFFECTED_MIN_GAMES) return null;

  const byPlayer = new Map<string, { name: string; on: TeamLog[]; off: TeamLog[] }>();
  for (const log of input.logs) {
    if (log.playerId === absent.playerId || log.minutes <= 0 || input.unavailable.has(log.playerId)) continue;
    const entry = byPlayer.get(log.playerId) ?? { name: log.name, on: [], off: [] };
    if (played.has(log.gameId)) entry.on.push(log);
    else if (without.has(log.gameId)) entry.off.push(log);
    byPlayer.set(log.playerId, entry);
  }
  const rows: AffectedRow[] = [];
  for (const [playerId, { name, on, off }] of byPlayer) {
    if (on.length < AFFECTED_MIN_GAMES || off.length < AFFECTED_MIN_GAMES) continue;
    const minutes: [number, number] = [mean(on.map((l) => l.minutes)), mean(off.map((l) => l.minutes))];
    if (minutes[1] - minutes[0] < AFFECTED_MIN_MINUTES_GAIN || minutes[1] < AFFECTED_MIN_MINUTES_WITHOUT) continue;
    rows.push({
      playerId,
      name,
      minutes,
      points: [mean(on.map((l) => l.points)), mean(off.map((l) => l.points))],
      games: [on.length, off.length],
    });
  }
  if (rows.length === 0) return null;
  rows.sort((a, b) => b.minutes[1] - b.minutes[0] - (a.minutes[1] - a.minutes[0]) || a.name.localeCompare(b.name));
  return { player: absent.name, since: absent.since, rows };
}
