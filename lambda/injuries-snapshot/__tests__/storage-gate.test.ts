import { describe, expect, it } from 'vitest';

import { MemoryStorageReservationStore } from '@/lib/ops/storage-admission';
import { INJURY_PHYSICAL_GROWTH_BOUND_BYTES } from '@/lib/ops/storage-growth-bounds';
import { STORAGE_RESERVATION_TABLE_NAME } from '@/lib/ops/storage-reservation-dynamo';
import {
  admitInjuryInvocation,
  admitInjuryWrites,
  planInjuryStorage,
} from '../storage-gate';

const now = '2026-12-03T16:00:00.000Z';
const freshAt = '2026-12-03T15:30:00.000Z';
const staleAt = '2026-12-03T14:00:00.000Z';

function measurement(clusterBytes: number, measuredAt = freshAt, valid = true) {
  return {
    clusterBytes,
    measuredAt,
    source: 'injuries-snapshot:pg_database',
    valid,
    complete: valid,
  };
}

describe('planInjuryStorage', () => {
  it('permits injury writes below the 450 MB halt', () => {
    expect(planInjuryStorage({ valid: true, clusterBytes: 343_000_000, measuredAt: freshAt }, now).mode).toBe(
      'normal'
    );
  });

  it('halts at 450 MB and when the measurement cannot be trusted', () => {
    expect(planInjuryStorage({ valid: true, clusterBytes: 450_000_000, measuredAt: freshAt }, now).mode).toBe(
      'halt'
    );
    expect(planInjuryStorage({ valid: true, clusterBytes: 343_000_000, measuredAt: staleAt }, now).mode).toBe(
      'halt'
    );
    expect(planInjuryStorage({ valid: false, clusterBytes: 1, measuredAt: freshAt }, now).mode).toBe('halt');
  });
});

describe('admitInjuryWrites', () => {
  it('reserves the certified injury bound', async () => {
    const reservations = new MemoryStorageReservationStore();
    const decision = await admitInjuryWrites({
      now,
      invocationId: 'inj-1',
      measurement: measurement(312_000_000),
      reservations,
    });
    expect(decision.mode).toBe('normal');
    expect(decision.boundBytes).toBe(INJURY_PHYSICAL_GROWTH_BOUND_BYTES);
    const ledger = await reservations.readLedger!();
    expect(ledger.ledger.active['inj-1']?.boundBytes).toBe(INJURY_PHYSICAL_GROWTH_BOUND_BYTES);
    await decision.settle();
    const settled = await reservations.readLedger!();
    expect(settled.ledger.active['inj-1']).toBeUndefined();
  });

  it('refuses when the injury bound cannot fit under the hard halt', async () => {
    const reservations = new MemoryStorageReservationStore();
    const decision = await admitInjuryWrites({
      now,
      invocationId: 'inj-2',
      measurement: measurement(440_000_000),
      reservations,
    });
    expect(decision.mode).toBe('halt');
  });
});

describe('admitInjuryInvocation', () => {
  it('refuses before provider work when STORAGE_RESERVATION_TABLE is missing', async () => {
    const decision = await admitInjuryInvocation({
      env: {},
      now,
      invocationId: 'inj-3',
      measureCluster: async () => measurement(312_000_000),
    });
    expect(decision.mode).toBe('halt');
    expect(decision.reason).toMatch(/storage reservation table is not configured/);
  });

  it('admits when the shared table name and cluster measure are configured', async () => {
    const reservations = new MemoryStorageReservationStore();
    const decision = await admitInjuryInvocation({
      env: { STORAGE_RESERVATION_TABLE: STORAGE_RESERVATION_TABLE_NAME },
      now,
      invocationId: 'inj-4',
      reservations,
      measureCluster: async () => measurement(312_000_000),
    });
    expect(decision.mode).toBe('normal');
    await decision.settle();
  });

  it('refuses when cluster measurement is invalid', async () => {
    const reservations = new MemoryStorageReservationStore();
    const decision = await admitInjuryInvocation({
      env: { STORAGE_RESERVATION_TABLE: STORAGE_RESERVATION_TABLE_NAME },
      now,
      invocationId: 'inj-5',
      reservations,
      measureCluster: async () => measurement(312_000_000, freshAt, false),
    });
    expect(decision.mode).toBe('halt');
  });
});
