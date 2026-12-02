/**
 * Cold replay proof that does not remove the hot ledger row.
 *
 * The hot replay path is not this function. A caller-supplied boolean is not
 * evidence. The returned object is what the retention classifier accepts,
 * and only until ACQ_COLD_EVIDENCE_MAX_AGE_MS.
 */

import { readArchivedEnvelope, type AcqArchiveStore } from '@/lib/acquisition/archive';
import {
  acquisitionColdKey,
  canonicalizeAcquisitionColdRecord,
  readAcquisitionColdRecord,
  type AcqLedgerColdRecord,
} from '@/lib/acquisition/cold-ledger';
import { envelopeSha256 } from '@/lib/acquisition/envelope';

/** A dry-run result is not a standing delete grant. */
export const ACQ_COLD_EVIDENCE_MAX_AGE_MS = 15 * 60 * 1000;

export type ColdReplayEvidence = {
  ok: boolean;
  requestId: string;
  metadataKey: string;
  metadataSha256: string | null;
  providerKey: string | null;
  envelopeSha256: string | null;
  bodySha256: string | null;
  metadataMatches: boolean;
  verifiedAt: string;
  reason: string;
};

function evidence(input: ColdReplayEvidence): ColdReplayEvidence {
  return input;
}

export async function verifyColdAcquisition(input: {
  store: AcqArchiveStore;
  expected: AcqLedgerColdRecord;
  now?: Date;
}): Promise<ColdReplayEvidence> {
  const now = input.now ?? new Date();
  const requestId = input.expected.request_id;
  const metadataKey = acquisitionColdKey(requestId);
  const base = {
    ok: false,
    requestId,
    metadataKey,
    metadataSha256: null,
    providerKey: input.expected.s3_key,
    envelopeSha256: null,
    bodySha256: null,
    metadataMatches: false,
    verifiedAt: now.toISOString(),
  };
  let expectedSha: string;
  try {
    expectedSha = canonicalizeAcquisitionColdRecord(input.expected).sha256;
  } catch {
    return evidence({ ...base, reason: 'invalid_metadata' });
  }
  let read;
  try {
    read = await readAcquisitionColdRecord(input.store, requestId);
  } catch {
    return evidence({ ...base, reason: 'store_error' });
  }
  if (read.status !== 'ok') return evidence({ ...base, reason: read.status });
  const metadataMatches = read.sha256 === expectedSha;
  if (!metadataMatches) {
    return evidence({ ...base, metadataSha256: read.sha256, reason: 'metadata_mismatch' });
  }
  try {
    const envelope = await readArchivedEnvelope(input.store, input.expected.s3_key);
    const envelopeHash = envelopeSha256(envelope);
    const bodyHash = envelope.response?.body_sha256 ?? null;
    const providerMatches =
      envelope.identity.request_id === requestId &&
      envelopeHash === input.expected.envelope_sha256 &&
      bodyHash === input.expected.body_sha256;
    if (!providerMatches) {
      return evidence({
        ...base,
        metadataSha256: read.sha256,
        metadataMatches: true,
        envelopeSha256: envelopeHash,
        bodySha256: bodyHash,
        reason: 'corrupt_provider',
      });
    }
    return evidence({
      ok: true,
      requestId,
      metadataKey,
      metadataSha256: read.sha256,
      providerKey: input.expected.s3_key,
      envelopeSha256: envelopeHash,
      bodySha256: bodyHash,
      metadataMatches: true,
      verifiedAt: now.toISOString(),
      reason: 'cold_replay_verified',
    });
  } catch (err) {
    const missing = err instanceof Error && err.message.startsWith('acquisition object not found');
    return evidence({
      ...base,
      metadataSha256: read.sha256,
      metadataMatches: true,
      reason: missing ? 'missing_provider' : 'corrupt_provider',
    });
  }
}
