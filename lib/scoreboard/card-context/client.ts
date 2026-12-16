/**
 * Browser reader for GET /api/scoreboard/context.
 * The scoreboard list renders first. A failed context read leaves the card fallback in place.
 */

export const CARD_CONTEXT_SCHEMA_VERSION = 'card-context.v1' as const;
export const CARD_CONTEXT_REFRESH_MS = 5 * 60 * 1000;

export type CardInjuryPlayer = {
  name: string;
  status: 'Out' | 'Doubtful' | 'Q';
};

export type CardInjuryTeam = {
  abbr: string;
  players: CardInjuryPlayer[];
  extra: number;
};

export type CardInjuryLineStatus = 'listed' | 'none' | 'unavailable';

/** One team's rest for the card's middle column. */
export type CardTeamRest =
  | { kind: 'unavailable' }
  | { kind: 'opener' }
  | { kind: 'rest'; daysRest: number; backToBack: boolean; thirdInFour: boolean };

export type CardRestTeams = { away: CardTeamRest; home: CardTeamRest };

export type CardForm = { wins: number; losses: number };
export type CardRanks = { offense: number; defense: number };

export type CardStoryAbsences = {
  players: Array<CardInjuryPlayer & { ppg: number | null; games: number }>;
  extra: number;
};

export type CardStory = {
  kind: string;
  headline: string;
  detail: string;
  form: { away: CardForm | null; home: CardForm | null };
  line: { path: Array<{ at: string; homeSpread: number }>; openTotal: number | null } | null;
  ranks: { away: CardRanks; home: CardRanks } | null;
  /** Null when the injury report is unavailable. */
  absences: { away: CardStoryAbsences; home: CardStoryAbsences } | null;
  affected: {
    player: string;
    linesAt: string | null;
    beforeNews: boolean;
    rows: Array<{
      name: string;
      minutes: [number, number];
      points: [number, number];
      games: [number, number];
      line: number | null;
    }>;
  } | null;
};

export type PregameCardContext = {
  schedule: string;
  /** Null on an older payload without per-team rest. The card then shows the schedule text. */
  restTeams: CardRestTeams | null;
  injuries: string;
  /** Missing or unknown injury status is treated as unavailable so the card can hide the row. */
  injuryStatus: CardInjuryLineStatus;
  /** Null on a text-only payload, or when the optional teams field is absent or unusable. */
  injuryTeams: CardInjuryTeam[] | null;
  /** Null when the payload has no separate caption. The injuries text still stands alone. */
  asOfLabel: string | null;
  /** ISO instant behind asOfLabel. Absent on an older payload. */
  asOf?: string;
  /** The headline and its numbers. Absent on an older payload: the card keeps its plain context panel. */
  story?: CardStory;
};

const INJURY_STATUSES = new Set<CardInjuryPlayer['status']>(['Out', 'Doubtful', 'Q']);
const INJURY_LINE_STATUSES = new Set<CardInjuryLineStatus>(['listed', 'none', 'unavailable']);

function readInjuryLineStatus(value: unknown): CardInjuryLineStatus {
  if (typeof value === 'string' && INJURY_LINE_STATUSES.has(value as CardInjuryLineStatus)) {
    return value as CardInjuryLineStatus;
  }
  return 'unavailable';
}

function readInjuryTeams(value: unknown): CardInjuryTeam[] | null {
  if (!Array.isArray(value)) return null;
  const teams: CardInjuryTeam[] = [];
  for (const team of value) {
    if (!team || typeof team !== 'object') return null;
    const abbr = (team as { abbr?: unknown }).abbr;
    const players = (team as { players?: unknown }).players;
    const extra = (team as { extra?: unknown }).extra;
    if (typeof abbr !== 'string' || abbr.trim() === '') return null;
    if (!Array.isArray(players)) return null;
    if (typeof extra !== 'number' || !Number.isInteger(extra) || extra < 0) return null;
    const parsed: CardInjuryPlayer[] = [];
    for (const player of players) {
      if (!player || typeof player !== 'object') return null;
      const name = (player as { name?: unknown }).name;
      const status = (player as { status?: unknown }).status;
      if (typeof name !== 'string' || name.trim() === '') return null;
      if (typeof status !== 'string' || !INJURY_STATUSES.has(status as CardInjuryPlayer['status'])) return null;
      parsed.push({ name, status: status as CardInjuryPlayer['status'] });
    }
    teams.push({ abbr, players: parsed, extra });
  }
  return teams;
}

function readTeamRest(value: unknown): CardTeamRest | null {
  if (!value || typeof value !== 'object') return null;
  const kind = (value as { kind?: unknown }).kind;
  if (kind === 'unavailable' || kind === 'opener') return { kind };
  if (kind !== 'rest') return null;
  const days = (value as { days_rest?: unknown }).days_rest;
  const backToBack = (value as { back_to_back?: unknown }).back_to_back;
  const thirdInFour = (value as { third_in_four?: unknown }).third_in_four;
  if (typeof days !== 'number' || !Number.isInteger(days) || days < 0) return null;
  if (typeof backToBack !== 'boolean' || typeof thirdInFour !== 'boolean') return null;
  return { kind: 'rest', daysRest: days, backToBack, thirdInFour };
}

function readRestTeams(value: unknown): CardRestTeams | null {
  if (!value || typeof value !== 'object') return null;
  const away = readTeamRest((value as { away?: unknown }).away);
  const home = readTeamRest((value as { home?: unknown }).home);
  return away && home ? { away, home } : null;
}

type Wire = Record<string, unknown>;

function obj(value: unknown): Wire | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Wire) : null;
}

function finite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function pair(value: unknown): [number, number] | null {
  return Array.isArray(value) && value.length === 2 && finite(value[0]) && finite(value[1]) ? [value[0], value[1]] : null;
}

function sides<T>(value: unknown, read: (side: unknown) => T | null): { away: T | null; home: T | null } {
  return { away: read(obj(value)?.away), home: read(obj(value)?.home) };
}

function bothSides<T>(value: unknown, read: (side: unknown) => T | null): { away: T; home: T } | null {
  const { away, home } = sides(value, read);
  return away && home ? { away, home } : null;
}

function readForm(value: unknown): CardForm | null {
  const form = obj(value);
  return form && finite(form.wins) && finite(form.losses) ? { wins: form.wins, losses: form.losses } : null;
}

function readRanks(value: unknown): CardRanks | null {
  const ranks = obj(value);
  return ranks && finite(ranks.offense) && finite(ranks.defense) ? { offense: ranks.offense, defense: ranks.defense } : null;
}

function readAbsences(value: unknown): CardStoryAbsences | null {
  const team = obj(value);
  if (!team || !Array.isArray(team.players) || !finite(team.extra)) return null;
  const players: CardStoryAbsences['players'] = [];
  for (const item of team.players) {
    const player = obj(item);
    if (!player || typeof player.name !== 'string' || !finite(player.games)) return null;
    if (!INJURY_STATUSES.has(player.status as CardInjuryPlayer['status'])) return null;
    players.push({
      name: player.name,
      status: player.status as CardInjuryPlayer['status'],
      ppg: finite(player.ppg) ? player.ppg : null,
      games: player.games,
    });
  }
  return { players, extra: team.extra };
}

function readAffected(value: unknown): CardStory['affected'] {
  const affected = obj(value);
  if (!affected || typeof affected.player !== 'string' || !Array.isArray(affected.rows)) return null;
  const rows = affected.rows.flatMap((item) => {
    const row = obj(item);
    const minutes = pair(row?.minutes);
    const points = pair(row?.points);
    const games = pair(row?.games);
    if (!row || typeof row.name !== 'string' || !minutes || !points || !games) return [];
    return [{ name: row.name, minutes, points, games, line: finite(row.line) ? row.line : null }];
  });
  if (rows.length === 0) return null;
  return {
    player: affected.player,
    linesAt: typeof affected.lines_at === 'string' ? affected.lines_at : null,
    beforeNews: affected.before_news === true,
    rows,
  };
}

/** Undefined keeps the card's plain context panel. One unusable section drops out on its own. */
function readStory(value: unknown): CardStory | undefined {
  const story = obj(value);
  if (!story || typeof story.headline !== 'string' || !story.headline.trim() || typeof story.detail !== 'string') {
    return undefined;
  }
  const line = obj(story.line);
  const path = Array.isArray(line?.path)
    ? line.path.flatMap((item) => {
        const point = obj(item);
        return point && typeof point.at === 'string' && finite(point.home_spread)
          ? [{ at: point.at, homeSpread: point.home_spread }]
          : [];
      })
    : [];
  return {
    kind: typeof story.kind === 'string' ? story.kind : 'plain',
    headline: story.headline,
    detail: story.detail,
    form: sides(story.form, readForm),
    line: line ? { path, openTotal: finite(line.open_total) ? line.open_total : null } : null,
    ranks: bothSides(story.ranks, readRanks),
    absences: bothSides(story.absences, readAbsences),
    affected: readAffected(story.affected),
  };
}

type Times = Array<string | null | undefined>;

/** "Lines: DraftKings, 4:15 PM · Injuries: 5:00 PM ET". Dated when not today. Null until either time is known. */
export function slateFreshnessLabel(input: { linesAt: Times; injuriesAt: Times; now?: Date }): string | null {
  const zone = { timeZone: 'America/New_York' } as const;
  const day = (value: Date) => value.toLocaleDateString('en-US', { ...zone, month: 'short', day: 'numeric' });
  const latest = (times: Times): string | null => {
    const ms = times.map((time) => Date.parse(time ?? '')).filter(Number.isFinite);
    if (ms.length === 0) return null;
    const at = new Date(Math.max(...ms));
    const clock = at.toLocaleTimeString('en-US', { ...zone, hour: 'numeric', minute: '2-digit' });
    return day(at) === day(input.now ?? new Date()) ? clock : `${day(at)}, ${clock}`;
  };
  const lines = latest(input.linesAt);
  const injuries = latest(input.injuriesAt);
  const parts = [lines ? `Lines: DraftKings, ${lines}` : null, injuries ? `Injuries: ${injuries}` : null].filter(Boolean);
  return parts.length > 0 ? `${parts.join(' · ')} ET` : null;
}

export function cardContextApiUrl(date: string): string {
  return `/api/scoreboard/context?date=${encodeURIComponent(date)}`;
}

/** 5 minutes while any game is still pregame. Null once every game is live, final, or otherwise not scheduled. */
export function cardContextPollDelayMs(
  games: Array<{ lifecycle?: string | null }> | null | undefined
): number | null {
  if (!games?.some((game) => game.lifecycle === 'scheduled')) return null;
  return CARD_CONTEXT_REFRESH_MS;
}

/**
 * Null keeps the card fallback: wrong schema, a documented store error, or a game entry
 * that is missing either line. An empty games map is a real empty slate.
 */
export function readCardContextPayload(body: unknown): Record<string, PregameCardContext> | null {
  if (!body || typeof body !== 'object') return null;
  const record = body as { schema_version?: unknown; games?: unknown; error?: unknown };
  if (record.schema_version !== CARD_CONTEXT_SCHEMA_VERSION) return null;
  if (record.error != null) return null;
  if (!record.games || typeof record.games !== 'object' || Array.isArray(record.games)) return null;
  const out: Record<string, PregameCardContext> = {};
  for (const [id, value] of Object.entries(record.games as Record<string, unknown>)) {
    if (!id || !value || typeof value !== 'object') return null;
    const scheduleRecord = (value as { schedule?: { text?: unknown; teams?: unknown } }).schedule;
    const schedule = scheduleRecord?.text;
    const injuryRecord = (value as {
      injuries?: { text?: unknown; status?: unknown; teams?: unknown; as_of_label?: unknown; as_of?: unknown };
    }).injuries;
    const injuries = injuryRecord?.text;
    if (typeof schedule !== 'string' || schedule.trim() === '') return null;
    if (typeof injuries !== 'string' || injuries.trim() === '') return null;
    const asOfRaw = injuryRecord?.as_of_label;
    const asOf = injuryRecord?.as_of;
    const story = readStory((value as { story?: unknown }).story);
    out[id] = {
      schedule,
      restTeams: readRestTeams(scheduleRecord?.teams),
      injuries,
      injuryStatus: readInjuryLineStatus(injuryRecord?.status),
      injuryTeams: readInjuryTeams(injuryRecord?.teams),
      asOfLabel: typeof asOfRaw === 'string' && asOfRaw.trim() !== '' ? asOfRaw : null,
      ...(typeof asOf === 'string' ? { asOf } : {}),
      ...(story ? { story } : {}),
    };
  }
  return out;
}
