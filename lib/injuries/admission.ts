/**
 * Injury ingestion uses the existing injury admission bound.
 * The collector stays inactive until INJURY_STORAGE_ADMISSION=required.
 */
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { collectClusterMeasurement } from '@/lib/ops/cluster-measurement';
import { createClusterMeasurementPgLeasor } from '@/lib/ops/cluster-measurement-pg';
import { admitPersistentWrite, type AdmissionMeasurement, type StorageReservationStore } from '@/lib/ops/storage-admission';
import { INJURY_PHYSICAL_GROWTH_BOUND_BYTES } from '@/lib/ops/storage-growth-bounds';
import { createDynamoStorageReservationStore, STORAGE_RESERVATION_TABLE_NAME } from '@/lib/ops/storage-reservation-dynamo';
import { createLambdaPgPool } from '@/lib/runtime/lambda-pg-pool';

export const INJURY_ADMISSION_TABLES = [
  'raw.injury_pull_runs',
  'raw.player_injuries',
  'raw.injury_collection_baselines',
  'analytics.player_injury_status_current',
  'analytics.player_injury_status_history',
] as const;

export async function admitInjuryIngestion(input: {
  env?: NodeJS.ProcessEnv;
  invocationId: string;
  now: string;
  measurement: AdmissionMeasurement;
  reservations?: StorageReservationStore;
}): Promise<{ allowed: boolean; reason: string; boundBytes: number }> {
  const boundBytes = INJURY_PHYSICAL_GROWTH_BOUND_BYTES;
  if (input.env?.INJURY_STORAGE_ADMISSION !== 'required') {
    return { allowed: false, reason: 'injury_ingestion_inactive', boundBytes };
  }
  if (!input.reservations) return { allowed: false, reason: 'injury_admission_unconfigured', boundBytes };
  const decision = await admitPersistentWrite({
    writerId: 'injuries-snapshot',
    kind: 'injury_ingestion',
    invocationId: input.invocationId,
    now: input.now,
    measurement: input.measurement,
    physicalGrowthBoundBytes: boundBytes,
    tables: INJURY_ADMISSION_TABLES,
    reservations: input.reservations,
  });
  return { allowed: decision.allowed, reason: decision.reason, boundBytes };
}

function databaseHost(env: NodeJS.ProcessEnv): string | null {
  try {
    return new URL(env.SUPABASE_DB_URL ?? '').hostname;
  } catch {
    return null;
  }
}

/** A production database is not opened unless this milestone's egress flag names that host. */
export function injuryMeasurementPermitted(env: NodeJS.ProcessEnv = process.env): boolean {
  const host = databaseHost(env);
  if (host === '127.0.0.1' || host === 'localhost') return true;
  return host != null && env.INJURY_ADMISSION_EGRESS === 'approved' && env.INJURY_ADMISSION_HOST === host;
}

export async function admitInjuryInvocation(input: {
  env?: NodeJS.ProcessEnv;
  invocationId: string;
  now: string;
}): Promise<{ allowed: boolean; reason: string; boundBytes: number }> {
  const env = input.env ?? process.env;
  const boundBytes = INJURY_PHYSICAL_GROWTH_BOUND_BYTES;
  if (env.INJURY_STORAGE_ADMISSION !== 'required') {
    return { allowed: false, reason: 'injury_ingestion_inactive', boundBytes };
  }
  if ((env.STORAGE_RESERVATION_TABLE ?? '').trim() !== STORAGE_RESERVATION_TABLE_NAME) {
    return { allowed: false, reason: 'injury_admission_unconfigured', boundBytes };
  }
  if (!injuryMeasurementPermitted(env)) {
    return { allowed: false, reason: 'injury_admission_egress_not_approved', boundBytes };
  }
  const pool = createLambdaPgPool(env);
  try {
    const collected = await collectClusterMeasurement(await createClusterMeasurementPgLeasor(pool).acquire());
    const measurement: AdmissionMeasurement = collected.valid && collected.clusterBytes != null && collected.databaseObservedAt
      ? {
          clusterBytes: collected.clusterBytes,
          measuredAt: input.now,
          databaseObservedAt: collected.databaseObservedAt,
          source: 'injuries-snapshot:pg_database',
          valid: true,
          complete: true,
        }
      : {
          clusterBytes: null,
          measuredAt: null,
          source: 'injuries-snapshot:pg_database',
          valid: false,
          complete: false,
        };
    return admitInjuryIngestion({
      env,
      invocationId: input.invocationId,
      now: input.now,
      measurement,
      reservations: createDynamoStorageReservationStore(new DynamoDBClient({}), STORAGE_RESERVATION_TABLE_NAME),
    });
  } finally {
    await pool.end();
  }
}
