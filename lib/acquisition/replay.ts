/**
 * Replay one acquisition by request id.
 *
 * The hot path reads the ledger row the caller still has and then the
 * provider object at that row's s3_key. It does not read the cold object.
 * The cold path runs only when the hot row is absent. It gets one
 * deterministic key, checks the ledger checksum, then reads the original
 * provider object. A failed check is returned as itself. The other object
 * is not used as a substitute.
 *
 * Game-status reuse does not call this module. Its lookup stays the bounded
 * hot-ledger query.
 */

import { readArchivedEnvelope, type AcqArchiveStore } from '@/lib/acquisition/archive';
import {
  readAcquisitionColdRecord,
  type AcqLedgerColdRecord,
} from '@/lib/acquisition/cold-ledger';
import { envelopeSha256, type AcqEnvelopeV1 } from '@/lib/acquisition/envelope';

export type AcquisitionHotLedger = {
  getByRequestId(requestId: string): Promise<AcqLedgerColdRecord | null>;
};

export type AcquisitionReplayResult =
  | { status: 'ok'; source: 'hot' | 'cold'; record: AcqLedgerColdRecord; envelope: AcqEnvelopeV1 }
  | {
      status:
        | 'not_found'
        | 'missing_metadata'
        | 'invalid_metadata'
        | 'missing_provider'
        | 'corrupt_provider'
        | 'unsupported_schema';
      source: 'hot' | 'cold' | 'none';
    };

function providerFailure(err: unknown): 'missing_provider' | 'corrupt_provider' {
  return err instanceof Error && err.message.startsWith('acquisition object not found')
    ? 'missing_provider'
    : 'corrupt_provider';
}

async function readProvider(
  store: AcqArchiveStore,
  record: AcqLedgerColdRecord,
  source: 'hot' | 'cold'
): Promise<AcquisitionReplayResult> {
  if (!record.s3_key) return { status: 'missing_provider', source };
  let envelope: AcqEnvelopeV1;
  try {
    envelope = await readArchivedEnvelope(store, record.s3_key);
  } catch (err) {
    return { status: providerFailure(err), source };
  }
  const bodyMatches = (envelope.response?.body_sha256 ?? null) === record.body_sha256;
  if (envelope.identity.request_id !== record.request_id || envelopeSha256(envelope) !== record.envelope_sha256 || !bodyMatches) {
    return { status: 'corrupt_provider', source };
  }
  return { status: 'ok', source, record, envelope };
}

export async function resolveAcquisitionReplay(input: {
  requestId: string;
  ledger: AcquisitionHotLedger;
  store: AcqArchiveStore;
}): Promise<AcquisitionReplayResult> {
  const hot = await input.ledger.getByRequestId(input.requestId);
  if (hot) {
    if (hot.request_id !== input.requestId || hot.schema_version !== 'acq-ledger-cold.v1') {
      return { status: 'invalid_metadata', source: 'hot' };
    }
    return readProvider(input.store, hot, 'hot');
  }
  const cold = await readAcquisitionColdRecord(input.store, input.requestId);
  if (cold.status === 'not_found') return { status: 'not_found', source: 'none' };
  if (cold.status !== 'ok') return { status: cold.status, source: 'cold' };
  return readProvider(input.store, cold.record, 'cold');
}

/**
 * Evidence for a later retention check. True only after a cold replay
 * succeeds. A hot hit does not prove the cold object. A boolean from the
 * caller is not accepted here.
 */
export function coldReplayEvidence(result: AcquisitionReplayResult): { replayPreserved: false } | { replayPreserved: true; reason: 'cold_replay_verified' } {
  if (result.status === 'ok' && result.source === 'cold') {
    return { replayPreserved: true, reason: 'cold_replay_verified' };
  }
  return { replayPreserved: false };
}
