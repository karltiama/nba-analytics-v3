import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest, NextResponse } from 'next/server';

const { requireBettingAuth, configuredRestorationStore, loadRestorationGame, restorationEvalRows, query } = vi.hoisted(() => ({
  requireBettingAuth: vi.fn(),
  configuredRestorationStore: vi.fn(),
  loadRestorationGame: vi.fn(),
  restorationEvalRows: vi.fn(),
  query: vi.fn(),
}));

vi.mock('@/lib/auth/require-betting-auth', () => ({
  requireBettingAuth: (...args: unknown[]) => requireBettingAuth(...args),
}));

vi.mock('@/lib/db', () => ({
  query: (...args: unknown[]) => query(...args),
  queryOne: vi.fn(),
}));

vi.mock('@/lib/props/s3-closing/source', () => ({
  historicalPropsSource: () => 'restoration',
}));

vi.mock('@/lib/historical/props-restoration-product', () => ({
  configuredRestorationStore: () => configuredRestorationStore(),
  loadRestorationGame: (...args: unknown[]) => loadRestorationGame(...args),
  restorationEvalRows: (...args: unknown[]) => restorationEvalRows(...args),
}));

import { GET } from '@/app/api/betting/research/prop-eval/route';

function authed() {
  return {
    ok: true as const,
    auth: { userId: '11111111-1111-1111-1111-111111111111', email: 'a@example.com', accessToken: 't' },
    withAuthCookies: (response: NextResponse) => response,
  };
}

describe('GET /api/betting/research/prop-eval restoration', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    requireBettingAuth.mockResolvedValue(authed());
    configuredRestorationStore.mockReturnValue({ get: async () => null });
    loadRestorationGame.mockResolvedValue({ artifact: { closing: { rows: [] } } });
    restorationEvalRows.mockReturnValue({
      rows: [{
        gameId: '940001',
        playerId: '17',
        playerName: 'Neto',
        sportsbook: 'draftkings',
        propType: 'points',
        side: 'over',
        lineValue: 20.5,
        decisionAt: '2026-10-21T23:00:00.000Z',
        decisionClock: '2026-10-21T23:00:00.000Z',
        oddsAmerican: -110,
        oddsDecimal: 1.91,
        impliedProbability: 0.524,
        statActual: 22,
        betWon: true,
        origin: 'preserved_research',
        decisionValid: true,
        observationCoverage: 'unavailable',
        timingEligible: true,
        outcomeAvailable: true,
        exclusion: null,
      }],
      sampleComplete: true,
      scored: 1,
      excluded: [],
      ambiguousDecisionClocks: 0,
    });
  });

  it('returns an authorized scored row without the historical evaluation view', async () => {
    const response = await GET(new NextRequest('http://localhost/api/betting/research/prop-eval?game_id=940001'));
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.rows[0]).toMatchObject({ gameId: '940001', statActual: 22, betWon: true, observationCoverage: 'unavailable' });
    expect(body.meta.sampleComplete).toBe(true);
    expect(query).not.toHaveBeenCalled();
  });

  it('rejects an unauthenticated request', async () => {
    requireBettingAuth.mockResolvedValue({
      ok: false,
      response: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }),
    });
    const response = await GET(new NextRequest('http://localhost/api/betting/research/prop-eval?game_id=940001'));
    expect(response.status).toBe(401);
    expect(loadRestorationGame).not.toHaveBeenCalled();
  });
});
