/**
 * Production archive for one bounded recovery invoke.
 * Each returned provider response is captured, written with the existing
 * acquisition envelope, and read back before any relational write.
 */

import { randomUUID } from 'node:crypto';
import {
  archiveEnvelope,
  buildEnvelope,
  deriveDataMetaHints,
  encodeBody,
  ledgerRowFromEnvelope,
  newRequestId,
  queryScopeId,
  readArchivedEnvelope,
  type AcqArchiveStore,
  type AcqEnvelopeV1,
  type CaptureResult,
} from '@/lib/acquisition';
import { filterResponseHeaders } from '@/lib/acquisition/headers';
import type { AcqLedgerWriter } from '@/lib/acquisition/ledger-pg';
import { S3AcqArchiveStore } from '@/lib/acquisition/s3-store';
import { idToken } from '@/lib/acquisition/keys';
import { decodeBody } from '@/lib/acquisition/capture';
import type { RecoveryArchiver, RecoveryArchiveResult } from './bounded-recovery';
import type { RecoveryPlan } from './recovery-plan';

export const RECOVERY_COLLECTOR = { name: 'nightly-bdl-updater', version: 'bounded-recovery.v1' } as const;
export const RECOVERY_PROVIDER = 'balldontlie';
export const RECOVERY_LEAGUE = 'nba';

export type RecoveryArchiveResources = {
  store: AcqArchiveStore;
  ledger: AcqLedgerWriter;
};

type RecordedCapture = {
  url: string;
  capture: CaptureResult;
};

let recorded: RecordedCapture[] = [];
let pullRunId = '';
let resourcesForTests: RecoveryArchiveResources | null = null;

export function setRecoveryArchiveResourcesForTests(resources: RecoveryArchiveResources | null): void {
  resourcesForTests = resources;
}

export function beginRecoveryCapture(invocationId?: string | null): void {
  recorded = [];
  const requested = (invocationId ?? '').trim();
  pullRunId = safePullRunId(requested);
}

export async function noteRecoveryResponse(url: string, response: Response, startedAt: Date): Promise<void> {
  const clone = response.clone();
  const responseReceivedAt = new Date();
  const bytes = new Uint8Array(await clone.arrayBuffer());
  const completedAt = new Date();
  recorded.push({
    url,
    capture: {
      request: requestOf(url),
      times: {
        request_started_at: startedAt.toISOString(),
        response_received_at: responseReceivedAt.toISOString(),
        body_completed_at: completedAt.toISOString(),
      },
      response: {
        http_status: clone.status,
        headers: filterResponseHeaders(clone.headers),
        content_encoding_received: clone.headers.get('content-encoding'),
        ...encodeBody(bytes),
      },
      transport_error: null,
    },
  });
}

export function createProductionRecoveryArchive(input: {
  env: NodeJS.ProcessEnv;
  openLedger?: () => AcqLedgerWriter;
}): RecoveryArchiver | null {
  const resources = resourcesForTests;
  if (resources) {
    return (payload) =>
      archiveCapturedRecovery({
        ...payload,
        captures: recorded,
        store: resources.store,
        ledger: resources.ledger,
        pullRunId,
        rawPrefix: rawPrefix(input.env),
      });
  }
  const bucket = (input.env.NBA_DATA_BUCKET ?? '').trim();
  if (!bucket || !input.openLedger) return null;
  const store = new S3AcqArchiveStore({
    bucket,
    region: (input.env.AWS_REGION ?? '').trim() || undefined,
  });
  const ledger = input.openLedger();
  return (payload) =>
    archiveCapturedRecovery({
      ...payload,
      captures: recorded,
      store,
      ledger,
      pullRunId,
      rawPrefix: rawPrefix(input.env),
    });
}

export async function archiveCapturedRecovery(input: {
  plan: RecoveryPlan;
  games: readonly unknown[];
  stats: readonly unknown[];
  captures: readonly RecordedCapture[];
  store: AcqArchiveStore;
  ledger: AcqLedgerWriter;
  pullRunId: string;
  rawPrefix?: string;
  now?: () => Date;
}): Promise<RecoveryArchiveResult> {
  if (input.captures.length === 0) {
    return { archived: false, reason: 'no provider responses were captured' };
  }
  const keys: string[] = [];
  const games: unknown[] = [];
  const stats: unknown[] = [];
  for (let index = 0; index < input.captures.length; index += 1) {
    const recordedCapture = input.captures[index];
    const family = endpointFamily(recordedCapture.url);
    if (!family) return { archived: false, reason: `unsupported recovery endpoint ${recordedCapture.url}` };
    const response = recordedCapture.capture.response;
    if (!response || response.http_status < 200 || response.http_status >= 300) {
      return { archived: false, reason: 'provider response was not successful' };
    }
    let envelope: AcqEnvelopeV1;
    try {
      envelope = envelopeFor(input.plan, recordedCapture, family, index, input.pullRunId);
    } catch (error) {
      return { archived: false, reason: error instanceof Error ? error.message : 'recovery envelope is invalid' };
    }
    try {
      await input.ledger.insertRow(ledgerRowFromEnvelope(envelope, null));
    } catch (error) {
      return { archived: false, reason: ledgerFailure(error) };
    }
    const outcome = await archiveEnvelope({
      store: input.store,
      envelope,
      rawPrefix: input.rawPrefix,
      now: input.now,
    });
    try {
      await input.ledger.updateArchiveOutcome(ledgerRowFromEnvelope(envelope, outcome));
    } catch (error) {
      return { archived: false, reason: ledgerFailure(error) };
    }
    if (outcome.status !== 'ARCHIVED' || !outcome.key) {
      const detail = outcome.status === 'ARCHIVE_FAILED' ? outcome.reason : outcome.status;
      return { archived: false, reason: `provider archive ${detail}` };
    }
    let stored: AcqEnvelopeV1;
    try {
      stored = await readArchivedEnvelope(input.store, outcome.key);
    } catch (error) {
      return { archived: false, reason: error instanceof Error ? error.message : 'archived response failed verification' };
    }
    let rows: unknown[];
    try {
      rows = rowsFromEnvelope(stored);
      await input.ledger.recordParseResult(envelope.identity.request_id, true, null);
    } catch (error) {
      const message = error instanceof Error ? error.message : 'archived response is not a provider page';
      await input.ledger.recordParseResult(envelope.identity.request_id, false, message).catch(() => undefined);
      return { archived: false, reason: message };
    }
    keys.push(outcome.key);
    if (family === 'games') games.push(...rows);
    else stats.push(...rows);
  }
  const gamesCovered = coversRows(input.games, games);
  if (!gamesCovered) return { archived: false, reason: 'archived games responses do not match the rows selected for write' };
  const statsCovered = coversRows(input.stats, stats);
  if (!statsCovered) return { archived: false, reason: 'archived stats responses do not match the rows selected for write' };
  return { archived: true, keys };
}

function safePullRunId(value: string): string {
  try {
    if (value) return idToken('pull_run_id', value);
  } catch {
    /* fall through */
  }
  return idToken('pull_run_id', `recovery-${randomUUID()}`);
}

function rawPrefix(env: NodeJS.ProcessEnv): string | undefined {
  const prefix = (env.NBA_RAW_PREFIX ?? '').trim();
  return prefix || undefined;
}

function requestOf(url: string): CaptureResult['request'] {
  const parsed = new URL(url);
  const params: Array<[string, string]> = [];
  parsed.searchParams.forEach((value, key) => {
    params.push([key, value]);
  });
  return {
    method: 'GET',
    base_url: parsed.origin,
    path: parsed.pathname,
    params,
    redacted_param_names: [],
  };
}

function endpointFamily(url: string): 'games' | 'stats' | null {
  const path = new URL(url).pathname;
  if (path.endsWith('/games')) return 'games';
  if (path.endsWith('/stats')) return 'stats';
  return null;
}

function envelopeFor(
  plan: RecoveryPlan,
  recordedCapture: RecordedCapture,
  family: 'games' | 'stats',
  pageIndex: number,
  runId: string
): AcqEnvelopeV1 {
  const capture = recordedCapture.capture;
  const parsed = new URL(recordedCapture.url);
  const seasonType = parsed.searchParams.get('season_type');
  return buildEnvelope({
    collector: RECOVERY_COLLECTOR,
    provider: RECOVERY_PROVIDER,
    league: RECOVERY_LEAGUE,
    endpoint_family: family,
    capture,
    page_index: pageIndex,
    cursor_in: parsed.searchParams.get('cursor'),
    identity: {
      request_id: newRequestId(),
      pull_run_id: runId,
      attempt: 1,
      parent_request_id: null,
    },
    scope: {
      kind: 'query',
      scope_id: queryScopeId(capture.request.path, capture.request.params),
      season: plan.seasonStartYear,
      season_type_requested: seasonType,
      date_window_et: [plan.startDate, plan.endDate],
    },
    controller_enqueued_at: null,
    derived_hints: deriveDataMetaHints(capture.response),
  });
}

function rowsFromEnvelope(envelope: AcqEnvelopeV1): unknown[] {
  if (!envelope.response) throw new Error('archived response has no body');
  const parsed = JSON.parse(decodeBody(envelope.response).toString('utf8')) as { data?: unknown };
  if (!Array.isArray(parsed.data)) throw new Error('archived response did not include a page of rows');
  return parsed.data;
}

function coversRows(required: readonly unknown[], archived: readonly unknown[]): boolean {
  const available = new Set(archived.map((row) => JSON.stringify(row)));
  return required.every((row) => available.has(JSON.stringify(row)));
}

function ledgerFailure(error: unknown): string {
  return error instanceof Error ? error.message : 'acquisition ledger write failed';
}
