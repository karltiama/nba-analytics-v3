import { NextRequest, NextResponse } from 'next/server';
import { requireBettingAuth } from '@/lib/auth/require-betting-auth';
import {
  getTodaysGames,
  getRecentGames,
  getAllTeamRatings,
  getTeamRecentForm,
  getGamesOdds,
  getTeamDefensiveRankings,
  getGamesForCalendarDate,
} from '@/lib/betting/queries';
import { loadDashboardGamesForEtDate } from '@/lib/betting/slate-date';
import {
  getTodayEtYmd,
  refreshBdlScheduleForEtDateRange,
} from '@/lib/balldontlie/refresh-schedule-from-bdl';
import {
  buildEnrichedTeamSide,
  enrichGameStatus,
  toNullableGameOdds,
} from '@/lib/betting/enrich-games-response';
import { isFinalStatus } from '@/lib/betting/normalize-game-status';
import { isLiveBdlScheduleRefreshEnabled } from '@/lib/runtime/ingestion-mode';
import { isIngestionFrozen } from '@/lib/betting/ai-briefing-eligibility';
import { resolvePropsMarketContext } from '@/lib/betting/props-market-context';

export const dynamic = 'force-dynamic';

/**
 * GET /api/betting/games
 *
 * Fetches games for the betting dashboard
 * Public for guests browsing Props Explorer (game picker). The body holds no user
 * data. Guests never trigger the live BDL schedule refresh and get a short edge
 * cache; signed-in responses are unchanged.
 * Query params:
 *   - date: YYYY-MM-DD (optional, defaults to today's games)
 *   - mode: 'today' | 'recent' (optional, defaults to 'today')
 *   - limit: number (optional, defaults to 10 for recent mode)
 *
 * Odds and season analytics fields are nullable — missing markets/ratings are null,
 * never fabricated 0 / -110.
 */
export async function GET(request: NextRequest) {
  const gate = await requireBettingAuth(request);
  const guest = !gate.ok;

  try {
    const searchParams = request.nextUrl.searchParams;
    const date = searchParams.get('date');
    const mode = searchParams.get('mode') || 'today';
    const limit = parseInt(searchParams.get('limit') || '10');
    const scope = (searchParams.get('scope') || '').trim().toLowerCase();
    const picker = (searchParams.get('picker') || '').trim().toLowerCase();

    const todayEt = getTodayEtYmd();
    const liveRefreshEnabled = isLiveBdlScheduleRefreshEnabled();

    async function maybeRefreshScheduleForEtDay(ymd: string) {
      if (guest || !liveRefreshEnabled || ymd !== todayEt) return;
      try {
        await refreshBdlScheduleForEtDateRange(ymd, ymd);
      } catch (e) {
        console.error('[api/betting/games] Live BDL schedule refresh failed:', e);
      }
    }

    let games;
    let displayDate: string;
    let gamePicker: 'calendar' | 'season' = 'season';

    if (date) {
      await maybeRefreshScheduleForEtDay(date);
      const marketContext = resolvePropsMarketContext({ dateEt: date, todayEt });
      const explorerCalendar =
        scope === 'explorer' && (picker === 'calendar' || marketContext === 'historical');
      if (explorerCalendar) {
        games = await getGamesForCalendarDate(date);
        gamePicker = 'calendar';
      } else {
        const loaded = await loadDashboardGamesForEtDate(date, todayEt);
        games = loaded.games;
        gamePicker = loaded.picker;
      }
      displayDate = date;
    } else if (mode === 'recent') {
      games = await getRecentGames(limit);
      displayDate = 'recent';
    } else {
      await maybeRefreshScheduleForEtDay(todayEt);
      games = await getTodaysGames();
      displayDate = todayEt;
    }

    const attachPinSeasonContext = gamePicker !== 'calendar';
    const [teamRatings, defRankings] = attachPinSeasonContext
      ? await Promise.all([getAllTeamRatings(), getTeamDefensiveRankings()])
      : [
          {} as Awaited<ReturnType<typeof getAllTeamRatings>>,
          [] as Awaited<ReturnType<typeof getTeamDefensiveRankings>>,
        ];

    const defRankMap: Record<string, number> = {};
    defRankings.forEach((r) => {
      defRankMap[r.team_id] = r.defensive_rank;
    });

    const teamIds = new Set<string>();
    games.forEach((game: { home_team_id: string; away_team_id: string }) => {
      teamIds.add(game.home_team_id);
      teamIds.add(game.away_team_id);
    });

    const recentFormResults = attachPinSeasonContext
      ? await Promise.all(
          Array.from(teamIds).map(async (teamId) => {
            const form = await getTeamRecentForm(teamId, 5);
            return { teamId, form };
          })
        )
      : [];
    const recentFormMap: Record<string, unknown[]> = {};
    recentFormResults.forEach(({ teamId, form }) => {
      recentFormMap[teamId] = form;
    });

    const gameIds = games.map((g: { game_id: string }) => g.game_id);
    const oddsMap = await getGamesOdds(gameIds, 'draftkings');

    const enrichedGames = games.map((game: Record<string, unknown>) => {
      const homeRatings = teamRatings[String(game.home_team_id)];
      const awayRatings = teamRatings[String(game.away_team_id)];
      const homeForm = recentFormMap[String(game.home_team_id)] || [];
      const awayForm = recentFormMap[String(game.away_team_id)] || [];
      const { status, statusRaw } = enrichGameStatus(
        game.status == null ? null : String(game.status),
        {
          startTime: game.start_time == null ? null : String(game.start_time),
          homeScore: game.home_score == null ? null : Number(game.home_score),
          awayScore: game.away_score == null ? null : Number(game.away_score),
        }
      );

      return {
        id: game.game_id,
        gameDate: game.game_date,
        startTime: game.start_time,
        status,
        statusRaw,
        homeTeam: buildEnrichedTeamSide({
          id: String(game.home_team_id),
          name: String(game.home_team_name),
          abbreviation: String(game.home_team_abbr),
          ratings: homeRatings,
          defensiveRank: defRankMap[String(game.home_team_id)],
          recentForm: homeForm,
        }),
        awayTeam: buildEnrichedTeamSide({
          id: String(game.away_team_id),
          name: String(game.away_team_name),
          abbreviation: String(game.away_team_abbr),
          ratings: awayRatings,
          defensiveRank: defRankMap[String(game.away_team_id)],
          recentForm: awayForm,
        }),
        homeScore: isFinalStatus(status) ? (game.home_score ?? null) : null,
        awayScore: isFinalStatus(status) ? (game.away_score ?? null) : null,
        odds: toNullableGameOdds(oddsMap[String(game.game_id)]),
      };
    });

    enrichedGames.sort((a, b) => {
      const aFinal = isFinalStatus(a.status) ? 1 : 0;
      const bFinal = isFinalStatus(b.status) ? 1 : 0;
      if (aFinal !== bFinal) return aFinal - bFinal;
      return new Date(String(a.startTime)).getTime() - new Date(String(b.startTime)).getTime();
    });

    const headers: Record<string, string> = guest
      ? { 'Cache-Control': 'public, s-maxage=60, stale-while-revalidate=120' }
      : {};
    return NextResponse.json({
      games: enrichedGames,
      meta: {
        count: enrichedGames.length,
        date: displayDate,
        mode: mode,
        dataSource: 'analytics.games',
        ingestionFrozen: isIngestionFrozen(),
        gamePicker,
      },
    }, { headers });
  } catch (error: unknown) {
    console.error('Error fetching betting games:', error);
    const message = error instanceof Error ? error.message : 'Failed to fetch games';
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
