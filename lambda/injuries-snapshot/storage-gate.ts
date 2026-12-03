/**
 * Injury storage gate.
 * Policy comes from decideLabeledStorageWrite(injury_ingestion).
 * A reservation is one conditional DynamoDB item in nba-storage-admission.
 * Missing, stale, or unconfigured inputs refuse the provider call and every injury write.
 */

import { DynamoDBClient } from '@aws-sdk/client-dynamodb';

import { collectClusterMeasurement } from '../../lib/ops/cluster-measurement';
import { createClusterMeasurementPgLeasor } from '../../lib/ops/cluster-measurement-pg';
import {
  decideLabeledStorageWrite,
  type StorageMeasurement,
  type StoragePressure,
} from '../../lib/ops/storage-budget';
import {
  admitPersistentWrite,
  type AdmissionMeasurement,
  type StorageAdmissionDecision,
  type StorageReservationStore,
} from '../../lib/ops/storage-admission';
import {
  createDynamoStorageReservationStore,
  STORAGE_RESERVATION_TABLE_NAME,
} from '../../lib/ops/storage-reservation-dynamo';
import { INJURY_PHYSICAL_GROWTH_BOUND_BYTES } from '../../lib/ops/storage-growth-bounds';

export const INJURY_STORAGE_WRITER = 'injuries-snapshot';

export const INJURY_NORMAL_TABLES = [
  'raw.injury_pull_runs',
  'raw.player_injuries',
  'raw.injury_collection_baselines',
  'analytics.player_injury_status_current',
  'analytics.player_injury_status_history',
  'analytics.player_identity_unresolved',
] as const;

export type InjuryStorageMode = 'normal' | 'halt';

export type InjuryStorageDecision = {
  mode: InjuryStorageMode;
  reason: string;
  pressure: StoragePressure;
  boundBytes: number;
  settle: () => Promise<void>;
};

const noopSettle = async (): Promise<void> => undefined;

function halt(
  reason: string,
  pressure: StoragePressure = 'unmeasured'
): InjuryStorageDecision {
  return {
    mode: 'halt',
    reason,
    pressure,
    boundBytes: INJURY_PHYSICAL_GROWTH_BOUND_BYTES,
    settle: noopSettle,
  };
}

export function planInjuryStorage(
  measurement: StorageMeasurement,
  now: string
): { mode: InjuryStorageMode; reason: string; pressure: StoragePressure } {
  const decision = decideLabeledStorageWrite({ kind: 'injury_ingestion' }, measurement, now);
  if (decision.allowed) {
    return { mode: 'normal', reason: decision.reason, pressure: decision.pressure };
  }
  return { mode: 'halt', reason: decision.reason, pressure: decision.pressure };
}

function measurementForPolicy(measurement: AdmissionMeasurement): StorageMeasurement {
  return {
    valid: measurement.valid,
    clusterBytes: measurement.clusterBytes,
    measuredAt: measurement.measuredAt,
  };
}

async function releaseAdmission(admission: StorageAdmissionDecision): Promise<void> {
  try {
    await admission.settle();
  } catch {
    // A failed settle leaves the hold. The next fresh measurement cannot drop an active hold.
  }
}

/** A measurement taken during this call is newer than the clock captured before it. That is fresh, not future-dated. */
function admissionClock(requested: string, measuredAt: string | null): string {
  const requestedMs = Date.parse(requested);
  const measuredMs = measuredAt == null ? Number.NaN : Date.parse(measuredAt);
  if (Number.isFinite(requestedMs) && Number.isFinite(measuredMs) && measuredMs > requestedMs) {
    return new Date(measuredMs).toISOString();
  }
  return requested;
}

export async function admitInjuryWrites(input: {
  now: string;
  invocationId: string;
  measurement: AdmissionMeasurement;
  reservations: StorageReservationStore;
}): Promise<InjuryStorageDecision> {
  const invocationId = input.invocationId.trim();
  if (invocationId === '') return halt('injury storage admission has no invocation id');

  const planned = planInjuryStorage(measurementForPolicy(input.measurement), input.now);
  if (planned.mode === 'halt') return halt(planned.reason, planned.pressure);

  const admission = await admitPersistentWrite({
    writerId: INJURY_STORAGE_WRITER,
    kind: 'injury_ingestion',
    invocationId,
    now: input.now,
    measurement: input.measurement,
    physicalGrowthBoundBytes: INJURY_PHYSICAL_GROWTH_BOUND_BYTES,
    tables: INJURY_NORMAL_TABLES,
    reservations: input.reservations,
  });
  if (!admission.allowed || admission.alreadySettled) {
    return halt(admission.reason, admission.pressure);
  }

  try {
    const noted = await input.reservations.noteWriteIntent({
      invocationId,
      writerId: INJURY_STORAGE_WRITER,
      boundBytes: INJURY_PHYSICAL_GROWTH_BOUND_BYTES,
      intentAt: input.now,
      inWrite: true,
    });
    if (!noted.ok) {
      await releaseAdmission(admission);
      return halt(noted.reason, admission.pressure);
    }
  } catch {
    await releaseAdmission(admission);
    return halt('reservation service failed; refusing the write', 'unmeasured');
  }

  return {
    mode: 'normal',
    reason: admission.reason,
    pressure: admission.pressure,
    boundBytes: INJURY_PHYSICAL_GROWTH_BOUND_BYTES,
    settle: async () => {
      await admission.settle();
    },
  };
}

export async function admitInjuryInvocation(input: {
  env: NodeJS.ProcessEnv;
  now: string;
  invocationId: string;
  reservations?: StorageReservationStore;
  measureCluster: () => Promise<AdmissionMeasurement>;
}): Promise<InjuryStorageDecision> {
  let reservations = input.reservations;
  if (!reservations) {
    const table = (input.env.STORAGE_RESERVATION_TABLE ?? '').trim();
    if (table !== STORAGE_RESERVATION_TABLE_NAME || input.invocationId.trim() === '') {
      return halt('storage reservation table is not configured');
    }
    try {
      reservations = createDynamoStorageReservationStore(new DynamoDBClient({}), table);
    } catch {
      return halt('storage reservation store is unavailable');
    }
  }

  let measured: AdmissionMeasurement;
  try {
    measured = await input.measureCluster();
  } catch {
    return halt('cluster measurement failed; refusing the write');
  }

  return admitInjuryWrites({
    now: admissionClock(input.now, measured.measuredAt),
    invocationId: input.invocationId,
    measurement: measured,
    reservations,
  });
}

type InjuryClusterPool = {
  connect: () => Promise<{
    query: (text: string, values?: unknown[]) => Promise<{ rows: Array<Record<string, unknown>> }>;
    release: () => void;
  }>;
};

export async function measureInjuryCluster(pool: InjuryClusterPool): Promise<AdmissionMeasurement> {
  const refused: AdmissionMeasurement = {
    clusterBytes: null,
    measuredAt: null,
    source: '',
    valid: false,
    complete: false,
  };
  try {
    const collected = await collectClusterMeasurement(await createClusterMeasurementPgLeasor(pool).acquire());
    if (!collected.valid || collected.clusterBytes == null || !collected.databaseObservedAt) return refused;
    return {
      clusterBytes: collected.clusterBytes,
      measuredAt: new Date().toISOString(),
      databaseObservedAt: collected.databaseObservedAt,
      source: 'injuries-snapshot:pg_database',
      valid: true,
      complete: true,
    };
  } catch {
    return refused;
  }
}
