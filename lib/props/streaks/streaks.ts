/**
 * Prop streaks: players who have gone over tonight's main line in each of their last five games or more.
 * Everything is measured against the line posted now, not the lines posted on those nights.
 */
import type { CurrentBoardRow } from '@/lib/props/s3-current-board/read';
import { consensusMainLine, type BookLineQuote } from '@/lib/content/video/last5/snapshot';

export const STREAK_MARKETS = ['points', 'rebounds', 'assists', 'threes', 'points_rebounds_assists'] as const;
export type StreakMarket = (typeof STREAK_MARKETS)[number];

/** Shortest run worth listing. */
export const MIN_STREAK = 5;
/** A line one book posts alone is not the market's line. */
export const MIN_BOOKS = 2;
/** Overs priced shorter than this are near-certain lines, and a streak over one says nothing. */
export const SHORTEST_PRICE = -200;
/** After a longer layoff the old run no longer describes the player's role. */
export const MAX_DAYS_SINCE_LAST_GAME = 14;
/** Fewer earlier games than this cannot back up or question a run. */
export const MIN_EARLIER_GAMES = 8;
export const MAX_STREAKS = 40;
/** Games shown on a card. A run can be longer. */
export const RECENT_GAMES = 10;
/** Extra minutes per game over the last five that count as a bigger role. */
export const ROLE_MINUTES = 4;

export type MarketLine = {
  playerId: string;
  market: StreakMarket;
  line: number;
  books: number;
  /** Best over price at exactly this line. */
  best: { odds: number; book: string };
};

/** One book's quotes are compared at its own main line, so alternate lines never set the number. */
export function mainMarketLines(
  rows: Pick<CurrentBoardRow, 'playerId' | 'propType' | 'marketType' | 'side' | 'line' | 'sportsbook' | 'oddsAmerican' | 'impliedProbability'>[]
): MarketLine[] {
  const markets = new Set<string>(STREAK_MARKETS);
  const groups = new Map<string, { playerId: string; market: StreakMarket; quotes: Array<BookLineQuote & { odds: number | null }> }>();
  for (const row of rows) {
    if (row.marketType !== 'over_under' || row.side !== 'over' || row.line == null || !markets.has(row.propType)) continue;
    const key = `${row.playerId}|${row.propType}`;
    const group = groups.get(key) ?? { playerId: row.playerId, market: row.propType as StreakMarket, quotes: [] };
    group.quotes.push({
      sportsbook: row.sportsbook,
      line: row.line,
      side: 'over',
      impliedProbability: row.impliedProbability,
      odds: row.oddsAmerican,
    });
    groups.set(key, group);
  }
  return [...groups.values()].flatMap(({ playerId, market, quotes }) => {
    const main = consensusMainLine(quotes);
    if (!main) return [];
    const at = quotes.filter((quote) => quote.line === main.line);
    const books = new Set(at.map((quote) => quote.sportsbook)).size;
    // Every American price that pays more is the larger number, on both sides of even money.
    const best = at.reduce<{ odds: number; book: string } | null>(
      (top, quote) => (quote.odds != null && quote.odds !== 0 && (!top || quote.odds > top.odds) ? { odds: quote.odds, book: quote.sportsbook } : top),
      null
    );
    return best ? [{ playerId, market, line: main.line, books, best }] : [];
  });
}

export type StreakLog = {
  gameId: string;
  /** ET date, YYYY-MM-DD. */
  date: string;
  teamId: string;
  opponent: string;
  home: boolean;
  minutes: number | null;
  points: number | null;
  rebounds: number | null;
  assists: number | null;
  threes: number | null;
};

export type StreakVerdict = 'backed_up' | 'mixed' | 'new' | 'early';

export type PropStreak = {
  player_id: string;
  player: string;
  team: string;
  opponent: string;
  home: boolean;
  game_id: string;
  start_time: string;
  market: StreakMarket;
  line: number;
  books: number;
  best_price: { odds: number; book: string };
  streak: number;
  /** Newest first, misses included, so a card can show where the run began. */
  recent: Array<{ date: string; opponent: string; home: boolean; value: number }>;
  season: { overs: number; games: number; average: number };
  /** The games before the run started. */
  earlier: { overs: number; games: number };
  verdict: StreakVerdict;
  minutes: { last5: number; earlier: number } | null;
  questionable: boolean;
  lines_at: string;
};

export function statValue(log: StreakLog, market: StreakMarket): number | null {
  if (market !== 'points_rebounds_assists') return log[market];
  return log.points == null || log.rebounds == null || log.assists == null ? null : log.points + log.rebounds + log.assists;
}

export function verdictOf(earlier: { overs: number; games: number }): StreakVerdict {
  if (earlier.games < MIN_EARLIER_GAMES) return 'early';
  const rate = earlier.overs / earlier.games;
  if (rate >= 0.55) return 'backed_up';
  return rate >= 0.4 ? 'mixed' : 'new';
}

function mean(values: Array<number | null>): number | null {
  const present = values.filter((value): value is number => value != null);
  return present.length === 0 ? null : present.reduce((sum, value) => sum + value, 0) / present.length;
}

const round1 = (value: number) => Math.round(value * 10) / 10;

export function daysBetween(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);
}

/** The run, or null when the player has not cleared the line in each of the last `MIN_STREAK` games. */
export function measureStreak(
  /** Games played, newest first. */
  logs: StreakLog[],
  market: StreakMarket,
  line: number
): Pick<PropStreak, 'streak' | 'recent' | 'season' | 'earlier' | 'verdict' | 'minutes'> | null {
  // A game with a missing stat cannot be counted either way, so it ends what is known.
  const missing = logs.findIndex((log) => statValue(log, market) == null);
  const known = missing === -1 ? logs : logs.slice(0, missing);
  const values = known.map((log) => statValue(log, market) as number);
  const stop = values.findIndex((value) => value <= line);
  const streak = stop === -1 ? values.length : stop;
  if (streak < MIN_STREAK) return null;
  const before = values.slice(streak);
  const earlier = { overs: before.filter((value) => value > line).length, games: before.length };
  const last5 = mean(known.slice(0, 5).map((log) => log.minutes));
  const priorMinutes = known.length - 5 >= MIN_EARLIER_GAMES ? mean(known.slice(5).map((log) => log.minutes)) : null;
  return {
    streak,
    recent: known.slice(0, RECENT_GAMES).map((log, index) => ({ date: log.date, opponent: log.opponent, home: log.home, value: values[index] })),
    season: {
      overs: streak + earlier.overs,
      games: values.length,
      average: round1(values.reduce((sum, value) => sum + value, 0) / values.length),
    },
    earlier,
    verdict: verdictOf(earlier),
    minutes: last5 != null && priorMinutes != null ? { last5: round1(last5), earlier: round1(priorMinutes) } : null,
  };
}

/**
 * Season rate pulled toward one half by ten games, so 9 of 10 does not outrank 24 of 28, plus a little
 * for a longer run.
 */
export function streakScore(streak: Pick<PropStreak, 'season' | 'streak'>): number {
  return (streak.season.overs + 5) / (streak.season.games + 10) + 0.01 * Math.min(streak.streak, 10);
}

export type StreakSort = 'longest' | 'consistent';

export function sortStreaks(streaks: PropStreak[], by: StreakSort): PropStreak[] {
  const longest = (a: PropStreak, b: PropStreak) => b.streak - a.streak;
  const consistent = (a: PropStreak, b: PropStreak) => streakScore(b) - streakScore(a);
  const [first, second] = by === 'longest' ? [longest, consistent] : [consistent, longest];
  return [...streaks].sort(
    (a, b) => first(a, b) || second(a, b) || a.player.localeCompare(b.player) || a.market.localeCompare(b.market)
  );
}

/** Each player's longest run, longest first. */
export function rankStreaks(streaks: PropStreak[]): PropStreak[] {
  const seen = new Set<string>();
  return sortStreaks(streaks, 'longest')
    .filter((streak) => !seen.has(streak.player_id) && Boolean(seen.add(streak.player_id)))
    .slice(0, MAX_STREAKS);
}
