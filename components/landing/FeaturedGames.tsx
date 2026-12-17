'use client';

import { Trophy } from 'lucide-react';
import { GameCard, type Game } from '@/components/betting';
import { twoWayMarketDisplay } from '@/lib/betting/market-probability';
import { LandingSection } from '@/components/landing/LandingSection';
import { LandingSectionHeader } from '@/components/landing/LandingSectionHeader';
import type { CardRestTeams, CardStory } from '@/lib/scoreboard/card-context/client';

type SampleRest = { away: number; home: number; awayB2B?: boolean; homeB2B?: boolean };

/** Fixed pregame story for a sample card, in the same shape the dashboard reads. */
function sampleContext(rest: SampleRest, story: CardStory): NonNullable<Game['pregameContext']> {
  const restTeams: CardRestTeams = {
    away: { kind: 'rest', daysRest: rest.away, backToBack: rest.awayB2B ?? false, thirdInFour: false },
    home: { kind: 'rest', daysRest: rest.home, backToBack: rest.homeB2B ?? false, thirdInFour: false },
  };
  return { schedule: null, restTeams, injuries: null, story };
}

function withMarketDisplay(
  game: Omit<Game, 'homeImpliedProb' | 'awayImpliedProb' | 'isFavorite' | 'isClose'>
): Game {
  const market = twoWayMarketDisplay(game.awayOdds.moneyline, game.homeOdds.moneyline);
  return {
    ...game,
    homeImpliedProb: market?.homePct ?? null,
    awayImpliedProb: market?.awayPct ?? null,
    isFavorite: market?.favorite ?? null,
    isClose: market?.isClose ?? false,
  };
}

/**
 * Public landing preview — static demo cards only.
 * Live slate data lives behind authenticated `/api/betting/games`
 * (Phase 1A.1). Do not call private betting APIs from this component.
 */
const DEMO_GAMES: Game[] = [
  withMarketDisplay({
    id: 'demo-1',
    homeTeam: {
      id: 'bos',
      name: 'Boston Celtics',
      abbreviation: 'BOS',
      record: '64-18',
    },
    awayTeam: {
      id: 'nyk',
      name: 'New York Knicks',
      abbreviation: 'NYK',
      record: '50-32',
    },
    startTime: '7:30 PM ET',
    homeOdds: { moneyline: -145, spread: -3.5, spreadOdds: -110 },
    awayOdds: { moneyline: 125, spread: 3.5, spreadOdds: -110 },
    overUnder: 224.5,
    overOdds: -110,
    underOdds: -110,
    matchupContext:
      'Boston has rest advantage. NYK enters on the second night of a back-to-back.',
    pregameContext: sampleContext({ away: 0, home: 2, awayB2B: true }, {
      kind: 'rest',
      headline: 'Knicks on tired legs in Boston',
      detail: 'New York played last night. Boston has had two days off and is 9-1 at home this month.',
      form: { away: { wins: 3, losses: 2 }, home: { wins: 4, losses: 1 } },
      line: {
        path: [
          { at: '2026-04-02T14:00:00Z', homeSpread: -1.5 },
          { at: '2026-04-02T18:00:00Z', homeSpread: -2.5 },
          { at: '2026-04-02T22:00:00Z', homeSpread: -3.5 },
        ],
        openTotal: 226.5,
      },
      ranks: { away: { offense: 6, defense: 11 }, home: { offense: 2, defense: 4 } },
      absences: {
        away: { players: [{ name: 'M. Robinson', status: 'Out', ppg: 5.1, games: 40 }], extra: 0 },
        home: { players: [{ name: 'K. Porziņģis', status: 'Q', ppg: 19.4, games: 52 }], extra: 0 },
      },
      affected: null,
    }),
  }),
  withMarketDisplay({
    id: 'demo-2',
    homeTeam: {
      id: 'okc',
      name: 'Oklahoma City Thunder',
      abbreviation: 'OKC',
      record: '68-14',
    },
    awayTeam: {
      id: 'den',
      name: 'Denver Nuggets',
      abbreviation: 'DEN',
      record: '50-32',
    },
    startTime: '9:00 PM ET',
    homeOdds: { moneyline: -160, spread: -4.5, spreadOdds: -110 },
    awayOdds: { moneyline: 135, spread: 4.5, spreadOdds: -110 },
    overUnder: 228.0,
    overOdds: -108,
    underOdds: -112,
    matchupContext:
      'OKC has rest advantage. DEN enters on the second night of a back-to-back.',
    pregameContext: sampleContext({ away: 0, home: 1, awayB2B: true }, {
      kind: 'ranks',
      headline: 'Top defense meets a top-five offense',
      detail: 'Denver scores efficiently, but OKC allows the fewest points per 100 possessions in the league.',
      form: { away: { wins: 2, losses: 3 }, home: { wins: 5, losses: 0 } },
      line: { path: [], openTotal: 228 },
      ranks: { away: { offense: 4, defense: 18 }, home: { offense: 3, defense: 1 } },
      absences: {
        away: { players: [], extra: 0 },
        home: { players: [{ name: 'C. Holmgren', status: 'Doubtful', ppg: 16.8, games: 28 }], extra: 0 },
      },
      affected: null,
    }),
  }),
  withMarketDisplay({
    id: 'demo-3',
    homeTeam: {
      id: 'lal',
      name: 'Los Angeles Lakers',
      abbreviation: 'LAL',
      record: '50-32',
    },
    awayTeam: {
      id: 'gsw',
      name: 'Golden State Warriors',
      abbreviation: 'GSW',
      record: '48-34',
    },
    startTime: '10:00 PM ET',
    homeOdds: { moneyline: -110, spread: -1.5, spreadOdds: -110 },
    awayOdds: { moneyline: -110, spread: 1.5, spreadOdds: -110 },
    overUnder: 231.5,
    overOdds: -110,
    underOdds: -110,
    matchupContext:
      'Usage shift for Dončić. Scoring and assists rise when Reaves is out.',
    pregameContext: sampleContext({ away: 1, home: 1 }, {
      kind: 'absence',
      headline: 'Reaves out, more shots for Dončić',
      detail: 'Without Reaves, Dončić has averaged more minutes and points. The lines were set before the news.',
      form: { away: { wins: 3, losses: 2 }, home: { wins: 3, losses: 2 } },
      line: { path: [], openTotal: 229.5 },
      ranks: null,
      absences: {
        away: { players: [], extra: 0 },
        home: { players: [{ name: 'A. Reaves', status: 'Out', ppg: 20.2, games: 60 }], extra: 0 },
      },
      affected: {
        player: 'Reaves',
        linesAt: '2026-04-02T19:00:00Z',
        beforeNews: true,
        rows: [
          { name: 'L. Dončić', minutes: [36, 38], points: [28.4, 32.1], games: [48, 9], line: 29.5 },
          { name: 'R. Hachimura', minutes: [28, 31], points: [12.6, 15.0], games: [48, 9], line: 13.5 },
        ],
      },
    }),
  }),
];

export function FeaturedGames({
  games = DEMO_GAMES,
  description = 'Illustration only — not today’s live slate. See tonight’s real games with no account needed.',
}: {
  games?: Game[];
  description?: string;
} = {}) {
  return (
    <LandingSection aria-labelledby="landing-featured-games-heading">
      <LandingSectionHeader
        id="landing-featured-games-heading"
        icon={Trophy}
        accent="lime"
        variant="watermark"
        title="Sample matchups"
        description={description}
        href="/tonight"
        linkLabel="See tonight's real slate"
        action="see_tonight"
      />

      <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4 md:gap-6">
        {games.map((game, index) => (
          <div
            key={game.id}
            className="fade-in h-full"
            style={{ animationDelay: `${index * 150}ms` }}
          >
            <GameCard game={game} samplePreview />
          </div>
        ))}
      </div>
    </LandingSection>
  );
}
