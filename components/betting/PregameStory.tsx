import { ChevronDown } from 'lucide-react';
import { TeamLogo } from '@/components/nba/TeamLogo';
import {
  LastFiveSkeleton,
  MarketCellsSkeleton,
  StoryDetailsLineSkeleton,
  StoryDetailsSkeleton,
  StoryTextSkeleton,
} from '@/components/betting/skeletons';
import type { Game } from '@/components/betting/GameCard';
import type { twoWayMarketDisplay } from '@/lib/betting/market-probability';
import type {
  CardForm,
  CardInjuryPlayer,
  CardRestTeams,
  CardStory,
  CardStoryAbsences,
} from '@/lib/scoreboard/card-context/client';

const INK = 'text-[#063F46]';
const LABEL = `type-interactive ${INK}`;

/** Under this many games, a points average is shown with its game count. */
const SHORT_SAMPLE_GAMES = 5;
/** The line chart shows only once the spread has moved this far. */
const CHART_MIN_MOVE = 2;

const CHIP: Record<CardInjuryPlayer['status'], { label: string; className: string }> = {
  Out: { label: 'Out', className: 'bg-[#FDECEC] text-[#B42318]' },
  Doubtful: { label: 'Dbt', className: 'bg-[#FFF1E6] text-[#B54708]' },
  Q: { label: 'Q', className: 'bg-[#FFF8E1] text-[#8A5A00]' },
};

function signed(value: number | null | undefined): string {
  if (value == null) return '—';
  return value > 0 ? `+${value}` : value < 0 ? `−${-value}` : `${value}`;
}

function ordinal(n: number): string {
  if (n % 100 >= 11 && n % 100 <= 13) return `${n}th`;
  return `${n}${['th', 'st', 'nd', 'rd'][n % 10] ?? 'th'}`;
}

function clock(iso: string): string {
  return new Date(iso)
    .toLocaleTimeString('en-US', { timeZone: 'America/New_York', hour: 'numeric', minute: '2-digit' })
    .replace(':00', '');
}

/** Short rest line for the card header. Null when either side is unknown. */
export function restNote(rest: CardRestTeams | null, awayAbbr: string, homeAbbr: string): string | null {
  if (!rest || rest.away.kind !== 'rest' || rest.home.kind !== 'rest') return null;
  const { away, home } = rest;
  if (away.backToBack && home.backToBack) return 'Both on a back-to-back';
  if (away.backToBack) return `${awayAbbr} on a back-to-back`;
  if (home.backToBack) return `${homeAbbr} on a back-to-back`;
  if (away.thirdInFour && home.thirdInFour) return 'Both: 3rd game in 4 nights';
  if (away.thirdInFour) return `${awayAbbr}: 3rd game in 4 nights`;
  if (home.thirdInFour) return `${homeAbbr}: 3rd game in 4 nights`;
  const days = (n: number) => `${n} ${n === 1 ? 'day' : 'days'}`;
  return away.daysRest === home.daysRest
    ? `Rest: ${days(away.daysRest)} each`
    : `Rest: ${awayAbbr} ${days(away.daysRest)}, ${homeAbbr} ${home.daysRest}`;
}

function Team({
  team,
  form,
  pending,
  right = false,
}: {
  team: Game['homeTeam'];
  form: CardForm | null;
  pending: boolean;
  right?: boolean;
}) {
  const nickname = team.name.endsWith('Trail Blazers')
    ? 'Trail Blazers'
    : team.name.trim().split(/\s+/).pop() || team.abbreviation;
  return (
    <div className={`flex min-w-0 items-center gap-2 ${right ? 'flex-row-reverse text-right' : ''}`} title={team.name}>
      <TeamLogo team={team.abbreviation} size="md" decorative />
      <div className="min-w-0">
        <div className={`type-card-data truncate ${INK}`}>{nickname}</div>
        <div className="type-secondary tabular-nums">{team.record ?? '—'}</div>
        {form ? (
          <div className="type-metadata whitespace-nowrap tabular-nums" data-last-five>
            {`Last ${form.wins + form.losses}: ${form.wins}-${form.losses}`}
          </div>
        ) : pending ? (
          <div className={right ? 'flex justify-end' : ''}>
            <LastFiveSkeleton />
          </div>
        ) : null}
      </div>
    </div>
  );
}

/** Spread through the day. Up is toward the home team. */
function LineChart({ path, homeAbbr }: { path: NonNullable<CardStory['line']>['path']; homeAbbr: string }) {
  if (path.length < 2) return null;
  const first = path[0];
  const last = path[path.length - 1];
  if (Math.abs(last.homeSpread - first.homeSpread) < CHART_MIN_MOVE) return null;
  const start = Date.parse(first.at);
  const span = Date.parse(last.at) - start;
  if (!(span > 0)) return null;
  const values = path.map((point) => point.homeSpread);
  const low = Math.min(...values);
  const range = Math.max(...values) - low;
  const x = (at: string) => (4 + ((Date.parse(at) - start) / span) * 88).toFixed(1);
  const y = (spread: number) => (6 + ((spread - low) / range) * 24).toFixed(1);
  const d = path
    .map((point, i) => (i === 0 ? `M${x(point.at)} ${y(point.homeSpread)}` : `H${x(point.at)} V${y(point.homeSpread)}`))
    .join(' ');
  return (
    <div className="w-24 shrink-0" data-line-chart>
      <svg
        viewBox="0 0 96 36"
        className="block h-9 w-24"
        role="img"
        aria-label={`${homeAbbr} spread went from ${signed(first.homeSpread)} at ${clock(first.at)} to ${signed(last.homeSpread)} at ${clock(last.at)}`}
      >
        <path d={d} fill="none" stroke="#063F46" strokeWidth="2.5" strokeLinejoin="round" strokeLinecap="round" />
        <circle cx={x(last.at)} cy={y(last.homeSpread)} r="3.5" fill="#063F46" />
      </svg>
      <div className="type-metadata flex justify-between" aria-hidden>
        <span>{clock(first.at)}</span>
        <span>{clock(last.at)}</span>
      </div>
    </div>
  );
}

function RankRow({
  offenseAbbr,
  offense,
  defenseAbbr,
  defense,
}: {
  offenseAbbr: string;
  offense: number;
  defenseAbbr: string;
  defense: number;
}) {
  const width = (rank: number) => `${((31 - rank) / 30) * 100}%`;
  const tone = (better: boolean) => (better ? 'bg-[#0B7A63]' : 'bg-[#B9CFCF]');
  return (
    <div data-rank-row>
      <div className="type-secondary flex justify-between gap-2 tabular-nums">
        <span>
          <strong className={`font-semibold ${INK}`}>{ordinal(offense)}</strong> {offenseAbbr} offense
        </span>
        <span>
          <strong className={`font-semibold ${INK}`}>{ordinal(defense)}</strong> {defenseAbbr} defense
        </span>
      </div>
      <div className="mt-1 grid grid-cols-2 gap-1" aria-hidden>
        <div className="flex h-1.5 justify-end rounded-full bg-[#EAF1F1]">
          <div className={`rounded-full ${tone(offense < defense)}`} style={{ width: width(offense) }} />
        </div>
        <div className="flex h-1.5 rounded-full bg-[#EAF1F1]">
          <div className={`rounded-full ${tone(defense < offense)}`} style={{ width: width(defense) }} />
        </div>
      </div>
    </div>
  );
}

function gameRange(values: number[]): string {
  const low = Math.min(...values);
  const high = Math.max(...values);
  return low === high ? `${low}` : `${low}–${high}`;
}

function AffectedProps({ affected }: { affected: NonNullable<CardStory['affected']> }) {
  const shift = ([from, to]: [number, number], digits: number) => `${from.toFixed(digits)} → ${to.toFixed(digits)}`;
  const withGames = gameRange(affected.rows.map((row) => row.games[0]));
  const withoutGames = gameRange(affected.rows.map((row) => row.games[1]));
  return (
    <div className="mx-4 mt-3.5 sm:mx-5" data-affected-props>
      <table className="w-full tabular-nums">
        <caption className={`${LABEL} pb-1 text-left`}>Props affected without {affected.player}</caption>
        <thead>
          <tr className="type-metadata text-left">
            <th className="font-medium" scope="col">With → without</th>
            <th className="font-medium" scope="col">Minutes</th>
            <th className="font-medium" scope="col">Points</th>
            <th className="text-right font-medium" scope="col">Pts line</th>
          </tr>
        </thead>
        <tbody className={`type-table-data ${INK}`}>
          {affected.rows.map((row) => (
            <tr key={row.name}>
              <th className="max-w-[7rem] truncate pr-2 text-left font-medium" scope="row">{row.name}</th>
              <td className="whitespace-nowrap pr-2">{shift(row.minutes, 0)}</td>
              <td className="whitespace-nowrap pr-2">{shift(row.points, 1)}</td>
              <td className="whitespace-nowrap text-right">
                {row.line ?? (affected.linesAt ? <span className="text-cc-secondary">None yet</span> : '—')}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="type-metadata mt-1" data-affected-note>
        {affected.linesAt
          ? `Lines from ${clock(affected.linesAt)}${affected.beforeNews ? ', before the news' : ''}. `
          : 'Prop lines are not available right now. '}
        {`${withGames} games with ${affected.player}, ${withoutGames} without.`}
      </p>
    </div>
  );
}

function AbsenceList({ team, side }: { team: CardStoryAbsences; side: 'away' | 'home' }) {
  return (
    <div className="min-w-0 space-y-1" data-story-absences={side}>
      {team.players.length === 0 ? <p className="type-secondary">Nobody listed</p> : null}
      {team.players.map((player) => (
        <div
          key={player.name}
          className="type-table-data flex items-center gap-1.5 tabular-nums"
          data-injury-status={player.status}
        >
          <span className={`type-badge w-8 shrink-0 rounded-md py-0.5 text-center ${CHIP[player.status].className}`}>
            {CHIP[player.status].label}
          </span>
          <span className={`min-w-0 flex-1 truncate ${INK}`} title={player.name}>
            {player.name}
            {player.games > 0 && player.games < SHORT_SAMPLE_GAMES ? (
              <span className="type-metadata">{` ${player.games} g`}</span>
            ) : null}
          </span>
          <span className={`shrink-0 font-semibold ${INK}`}>{player.ppg == null ? '—' : player.ppg.toFixed(1)}</span>
        </div>
      ))}
      {team.extra > 0 ? <p className="type-metadata">+{team.extra} more</p> : null}
    </div>
  );
}

function PriceRow({ abbr, value, pct, favorite }: { abbr: string; value: string; pct?: number; favorite: boolean }) {
  return (
    <div className={`whitespace-nowrap text-sm leading-5 ${INK} ${favorite ? 'font-bold' : 'font-medium'}`}>
      {abbr} {value}
      {pct != null ? <span className="font-medium text-cc-secondary">{` ${pct}%`}</span> : null}
    </div>
  );
}

/** What the folded part of a compact card holds, so nobody has to open it to know who is missing. */
function detailsSummary(story: CardStory): string {
  const { absences } = story;
  const listed = absences
    ? [absences.away, absences.home].reduce((sum, team) => sum + team.players.length + team.extra, 0)
    : null;
  const injuries = listed == null ? 'No injury report yet' : listed === 0 ? 'Nobody out' : `${listed} out or in doubt`;
  const rest = story.affected ? `props without ${story.affected.player}` : story.ranks ? 'matchup ranks' : null;
  return rest ? `${injuries}, ${rest}` : injuries;
}

/** Affected props or league ranks, then who is out. */
function StoryDetails({ story, away, home }: { story: CardStory; away: string; home: string }) {
  return (
    <>
      {story.affected ? (
        <AffectedProps affected={story.affected} />
      ) : story.ranks ? (
        <div className="mx-4 mt-3.5 space-y-2 sm:mx-5" data-story-ranks>
          <h4 className={LABEL}>Matchup, league rank</h4>
          <RankRow offenseAbbr={away} offense={story.ranks.away.offense} defenseAbbr={home} defense={story.ranks.home.defense} />
          <RankRow offenseAbbr={home} offense={story.ranks.home.offense} defenseAbbr={away} defense={story.ranks.away.defense} />
        </div>
      ) : null}
      <div className="mx-4 mt-3.5 min-h-28 sm:mx-5">
        <h4 className={`${LABEL} mb-1`}>Out or in doubt, points a game</h4>
        {story.absences ? (
          <div className="grid grid-cols-2 gap-4">
            <AbsenceList team={story.absences.away} side="away" />
            <AbsenceList team={story.absences.home} side="home" />
          </div>
        ) : (
          <p className="type-secondary" data-injuries-unavailable>No injury report yet.</p>
        )}
      </div>
    </>
  );
}

/** Everything between the header and the buttons on a pregame card. A null story is still loading. */
export function PregameStoryBody({
  game,
  story,
  market,
  hasOdds,
  compact = false,
}: {
  game: Game;
  story: CardStory | null;
  market: ReturnType<typeof twoWayMarketDisplay>;
  hasOdds: boolean;
  compact?: boolean;
}) {
  const away = game.awayTeam.abbreviation;
  const home = game.homeTeam.abbreviation;
  const favorite = market?.favorite ?? game.isFavorite;
  const openTotal = story?.line?.openTotal ?? null;
  const totalMoved = openTotal != null && game.overUnder != null && openTotal !== game.overUnder;
  const cell = 'min-w-0 px-2 py-2 sm:px-2.5';
  return (
    <>
      {story ? null : <span className="sr-only">Loading game context</span>}
      <div className="grid grid-cols-2 items-center gap-2 px-4 pb-2.5 pt-3 sm:px-5">
        <Team team={game.awayTeam} form={story?.form.away ?? null} pending={!story} />
        <Team team={game.homeTeam} form={story?.form.home ?? null} pending={!story} right />
      </div>

      <div className={`mx-4 rounded-xl bg-[#E8F6F1] px-3 py-2.5 sm:mx-5 ${compact ? 'min-h-[84px]' : 'min-h-[112px]'}`} data-story={story?.kind ?? 'loading'}>
        {story ? (
          <>
            <div className="flex items-start justify-between gap-3">
              <h3 className={`text-balance text-xl font-semibold leading-6 ${INK}`}>{story.headline}</h3>
              {story.line ? <LineChart path={story.line.path} homeAbbr={home} /> : null}
            </div>
            <p className={`mt-1 text-pretty text-sm leading-5 ${INK}`} data-story-detail>
              {story.detail}
            </p>
          </>
        ) : (
          <StoryTextSkeleton />
        )}
      </div>

      <div
        className="mx-4 mt-3 grid grid-cols-[1fr_0.8fr_1.35fr] divide-x divide-[#DCE9EA] rounded-xl border border-[#DCE9EA] tabular-nums sm:mx-5"
        data-story-market
      >
        {hasOdds ? (
          <>
            <div className={cell}>
              <div className="type-metadata">Spread</div>
              <PriceRow abbr={away} value={signed(game.awayOdds.spread)} favorite={favorite === 'away'} />
              <PriceRow abbr={home} value={signed(game.homeOdds.spread)} favorite={favorite === 'home'} />
            </div>
            <div className={cell}>
              <div className="type-metadata">Total</div>
              <div className={`text-sm font-bold leading-5 ${INK}`}>{game.overUnder ?? '—'}</div>
              {totalMoved ? <div className="type-secondary whitespace-nowrap" data-total-was>{`was ${openTotal}`}</div> : null}
            </div>
            <div className={cell}>
              <div className="type-metadata">Moneyline, win %</div>
              <PriceRow abbr={away} value={signed(game.awayOdds.moneyline)} pct={market?.awayPct} favorite={favorite === 'away'} />
              <PriceRow abbr={home} value={signed(game.homeOdds.moneyline)} pct={market?.homePct} favorite={favorite === 'home'} />
            </div>
          </>
        ) : game.oddsPending ? (
          <MarketCellsSkeleton />
        ) : (
          <p className="type-secondary col-span-3 px-3 py-2">Lines are not posted yet.</p>
        )}
      </div>
      {hasOdds && game.oddsFreshness === 'stale' && game.marketCaption ? (
        <p className="type-metadata mx-4 mt-1 sm:mx-5" data-market-source>
          <span className="text-amber-800">{game.marketCaption}</span>
        </p>
      ) : null}

      {story && compact ? (
        <details className="group mx-4 mt-2 sm:mx-5" data-story-more>
          <summary className="type-interactive flex min-h-[44px] cursor-pointer list-none items-center justify-between gap-2 text-[#075B5C] [&::-webkit-details-marker]:hidden">
            <span className="min-w-0 truncate">{detailsSummary(story)}</span>
            <ChevronDown className="h-4 w-4 shrink-0 transition-transform group-open:rotate-180" aria-hidden="true" />
          </summary>
          {/* The sections carry the card's own side margins, which the summary line already has. */}
          <div className="-mx-4 -mt-3 sm:-mx-5">
            <StoryDetails story={story} away={away} home={home} />
          </div>
        </details>
      ) : story ? (
        <StoryDetails story={story} away={away} home={home} />
      ) : compact ? (
        <StoryDetailsLineSkeleton />
      ) : (
        <StoryDetailsSkeleton />
      )}
    </>
  );
}
