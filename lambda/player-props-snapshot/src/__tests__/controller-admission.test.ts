import { describe, expect, it } from 'vitest';
import { MemoryStorageReservationStore } from '../../../../lib/ops/storage-admission';
import { CLUSTER_HALT_BYTES, CLUSTER_WARNING_BYTES } from '../../../../lib/ops/storage-budget';
import {
  PROPS_CONTROLLER_PHYSICAL_GROWTH_BOUND_BYTES,
  PROPS_PULL_CONTROL_PHYSICAL_GROWTH_BOUND_BYTES,
} from '../../../../lib/ops/storage-growth-bounds';
import { admitPropsController, PROPS_CONTROLLER_WRITER } from '../../storage-gate';

const NOW = '2026-12-02T16:00:00.000Z';

function measurement(clusterBytes: number) {
  return {
    clusterBytes,
    measuredAt: NOW,
    databaseObservedAt: NOW,
    source: 'test',
    valid: true,
    complete: true,
  };
}

describe('props controller admission', () => {
  it('keeps the measured controller and worker bounds', () => {
    expect(PROPS_CONTROLLER_PHYSICAL_GROWTH_BOUND_BYTES).toBe(114_688);
    expect(PROPS_PULL_CONTROL_PHYSICAL_GROWTH_BOUND_BYTES).toBe(212_992);
    expect(CLUSTER_WARNING_BYTES).toBe(350_000_000);
    expect(CLUSTER_HALT_BYTES).toBe(450_000_000);
  });

  it('reserves the controller envelope when both ceilings have room and settles it', async () => {
    const reservations = new MemoryStorageReservationStore();
    const decision = await admitPropsController({
      now: NOW,
      invocationId: 'controller-1',
      measurement: measurement(300_000_000),
      reservations,
    });
    expect(decision.mode).toBe('current_only');
    expect(decision.boundBytes).toBe(114_688);
    const held = await reservations.readLedger!();
    expect(held.ledger.active['controller-1']).toMatchObject({
      writerId: PROPS_CONTROLLER_WRITER,
      boundBytes: 114_688,
      inWrite: true,
    });
    await decision.settle();
    const settled = await reservations.readLedger!();
    expect(settled.ledger.active['controller-1']).toBeUndefined();
    expect(settled.ledger.settled['controller-1']?.boundBytes).toBe(114_688);
  });

  it('refuses at the operating target without reserving', async () => {
    const reservations = new MemoryStorageReservationStore();
    const cluster = CLUSTER_WARNING_BYTES - PROPS_CONTROLLER_PHYSICAL_GROWTH_BOUND_BYTES;
    const decision = await admitPropsController({
      now: NOW,
      invocationId: 'controller-tight',
      measurement: measurement(cluster),
      reservations,
    });
    expect(decision.mode).toBe('halt');
    expect(decision.reason).toBe('operating target leaves no room for the controller write');
    const ledger = await reservations.readLedger!();
    expect(ledger.ledger.protectedBytes).toBe(0);
    expect(ledger.ledger.active).toEqual({});
  });

  it('counts an outstanding reservation against the operating target', async () => {
    const reservations = new MemoryStorageReservationStore();
    const existing = await reservations.reserve({
      invocationId: 'scoreboard-hold',
      writerId: 'scoreboard-collector',
      operation: 'scoreboard',
      boundBytes: 29_179_904,
      roomBytes: CLUSTER_HALT_BYTES,
      measurementAt: NOW,
    });
    expect(existing.ok).toBe(true);
    const cluster = CLUSTER_WARNING_BYTES - 29_179_904 - PROPS_CONTROLLER_PHYSICAL_GROWTH_BOUND_BYTES;
    const decision = await admitPropsController({
      now: NOW,
      invocationId: 'controller-beside',
      measurement: measurement(cluster),
      reservations,
    });
    expect(decision.mode).toBe('halt');
    const ledger = await reservations.readLedger!();
    expect(ledger.ledger.active['controller-beside']).toBeUndefined();
    expect(ledger.ledger.active['scoreboard-hold']?.boundBytes).toBe(29_179_904);
  });

  // Dec 17 2026: injuries settled a 15.1 MB hold at 08:00:15 ET; the 08:00:24 controller
  // measurement already included that write but the pre-check still counted the hold.
  const INJURY_BOUND = 15_100_000;
  const EARLIER = '2026-12-02T15:59:50.000Z';

  async function settledInjuryHold(reservations: MemoryStorageReservationStore, observedThrough: string) {
    const reserved = await reservations.reserve({
      invocationId: 'injuries-run',
      writerId: 'injuries-collector',
      operation: 'injuries',
      boundBytes: INJURY_BOUND,
      roomBytes: CLUSTER_HALT_BYTES,
      measurementAt: '2026-12-02T15:59:40.000Z',
    });
    expect(reserved.ok).toBe(true);
    await reservations.settle({
      invocationId: 'injuries-run',
      writerId: 'injuries-collector',
      boundBytes: INJURY_BOUND,
      settledAt: EARLIER,
      measurementAt: EARLIER,
      observedThrough,
    });
  }

  it('ignores a settled hold that the newer measurement already includes', async () => {
    const reservations = new MemoryStorageReservationStore();
    await settledInjuryHold(reservations, EARLIER);
    const cluster = CLUSTER_WARNING_BYTES - 5_700_000;
    const decision = await admitPropsController({
      now: NOW,
      invocationId: 'controller-after-injuries',
      measurement: measurement(cluster),
      reservations,
    });
    expect(decision.mode).toBe('current_only');
    await decision.settle();
  });

  it('still counts a settled hold the measurement may not include yet', async () => {
    const reservations = new MemoryStorageReservationStore();
    await settledInjuryHold(reservations, NOW);
    const cluster = CLUSTER_WARNING_BYTES - 5_700_000;
    const decision = await admitPropsController({
      now: NOW,
      invocationId: 'controller-same-instant',
      measurement: measurement(cluster),
      reservations,
    });
    expect(decision.mode).toBe('halt');
    expect(decision.reason).toBe('operating target leaves no room for the controller write');
  });
});
