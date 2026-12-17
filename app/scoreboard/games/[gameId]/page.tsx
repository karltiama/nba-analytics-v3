import { notFound } from 'next/navigation';
import { PregameMatchupView } from '@/components/scoreboard/PregameMatchupView';
import { isScoreboardGameId, parseSlateDate } from '@/lib/pregame-matchup/href';
import { loadPregameMatchup } from '@/lib/pregame-matchup/load';
import { createSupabaseServerClient } from '@/lib/supabase/server';

async function isSignedIn(): Promise<boolean> {
  try {
    const supabase = await createSupabaseServerClient();
    const { data } = await supabase.auth.getUser();
    return Boolean(data.user);
  } catch {
    return false;
  }
}

/** Guests can't open the dashboard, so their back link returns to the public slate. */
function guestReturnHref(returnHref: string): string {
  const date = parseSlateDate(new URL(returnHref, 'http://x').searchParams.get('date'));
  return date ? `/tonight?date=${date}` : '/tonight';
}

export const dynamic = 'force-dynamic';

export default async function ScoreboardMatchupPage({
  params,
  searchParams,
}: {
  params: Promise<{ gameId: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { gameId } = await params;
  const query = await searchParams;
  const rawDate = Array.isArray(query.date) ? query.date[0] : query.date;
  const slateDate = parseSlateDate(rawDate);
  if (!isScoreboardGameId(gameId)) notFound();
  const model = await loadPregameMatchup({ gameId, slateDate });
  if (!model) notFound();
  // Public page: the matchup breakdown needs no account.
  const view = (await isSignedIn()) ? model : { ...model, returnHref: guestReturnHref(model.returnHref) };
  return <PregameMatchupView model={view} />;
}
