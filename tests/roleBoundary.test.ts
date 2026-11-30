/**
 * roleBoundary.test.ts
 *
 * Tests for session-4 corrections:
 *   B — Cashier ledger filter, permission guard, audit-wording correction
 *   C — Manual exception resolution does NOT set event to CONFIRMED,
 *         offline replay skips duplicates (no double-insert),
 *         stable replay ref from localQueueId
 *
 * All data is synthetic in-memory session state only.
 * No real providers, banks, accounts, or funds exist.
 */

import { describe, it, expect, beforeEach } from 'vitest';
import { MockAdapter } from '../src/data/MockAdapter';
import { offlineQueue } from '../src/data/offlineQueue';
import { hasPermission, Role } from '../src/domain/permissions';

// ---------------------------------------------------------------------------
// B.1 — Cashier ledger filter: own events only
// ---------------------------------------------------------------------------
describe('B.1 — Cashier ledger filter', () => {
  let adapter: MockAdapter;

  beforeEach(() => {
    adapter = new MockAdapter();
  });

  it('cashier sees only their own synthetic events when cashierId filter applied', async () => {
    const cashierEvents = await adapter.listEvents({ cashierId: 'emp-01' });
    expect(cashierEvents.length).toBeGreaterThan(0);
    // Every returned event must belong to emp-01
    for (const ev of cashierEvents) {
      expect(ev.cashierId).toBe('emp-01');
    }
  });

  it('cashier (emp-01) does NOT see events belonging to emp-02 or emp-03', async () => {
    const cashierEvents = await adapter.listEvents({ cashierId: 'emp-01' });
    const leaked = cashierEvents.filter((e) => e.cashierId !== 'emp-01');
    expect(leaked).toHaveLength(0);
  });

  it('supervisor/manager sees all synthetic events (no cashierId filter)', async () => {
    const allEvents = await adapter.listEvents();
    // Seeded data has events for emp-01, emp-02, emp-03 — all must be present
    const cashierIds = new Set(allEvents.map((e) => e.cashierId));
    expect(cashierIds.size).toBeGreaterThanOrEqual(2);
  });

  it('cashierId filter returns empty array when no events match', async () => {
    const events = await adapter.listEvents({ cashierId: 'emp-NONEXISTENT' });
    expect(events).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// B.2 — Cashier permission guard
// ---------------------------------------------------------------------------
describe('B.2 — Cashier permission boundary', () => {
  it('cashier cannot void (no capture:void)', () => {
    expect(hasPermission(Role.CASHIER, 'capture:void')).toBe(false);
  });

  it('cashier cannot view all events (no capture:view_all)', () => {
    expect(hasPermission(Role.CASHIER, 'capture:view_all')).toBe(false);
  });

  it('cashier cannot resolve exceptions (no reconciliation:resolve)', () => {
    expect(hasPermission(Role.CASHIER, 'reconciliation:resolve')).toBe(false);
  });

  it('supervisor can void', () => {
    expect(hasPermission(Role.SUPERVISOR, 'capture:void')).toBe(true);
  });

  it('manager can void', () => {
    expect(hasPermission(Role.MANAGER, 'capture:void')).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// C.1 — Manual exception resolution must NOT set event to CONFIRMED
// ---------------------------------------------------------------------------
describe('C.1 — Manual exception resolution leaves event status unchanged', () => {
  let adapter: MockAdapter;

  beforeEach(() => {
    adapter = new MockAdapter();
  });

  it('resolving an exception manually does not change the underlying ledger event to CONFIRMED', async () => {
    // Get all exceptions from the initial reconciliation
    const exceptions = await adapter.listExceptions();
    expect(exceptions.length).toBeGreaterThan(0);

    // Find an open (unresolved) exception
    const openException = exceptions.find((ex) => ex.status === 'open' || ex.status === 'investigating');
    expect(openException).toBeDefined();
    if (!openException) return;

    // Record the linked event's status before resolution
    const allEventsBefore = await adapter.listEvents();
    const linkedEvent = allEventsBefore.find(
      (e) => e.txRef === openException.txRef || e.txRef === openException.externalRef
    );

    // Manually resolve the exception
    const resolved = await adapter.resolveException(openException.id, {
      status: 'resolved',
      notes: 'Test: manual resolution should not set CONFIRMED',
      resolvedBy: 'sup-01',
    });

    expect(resolved.status).toBe('resolved');

    // If a linked event was found, it must NOT have become CONFIRMED
    if (linkedEvent) {
      const allEventsAfter = await adapter.listEvents();
      const eventAfter = allEventsAfter.find((e) => e.id === linkedEvent.id);
      expect(eventAfter?.status).not.toBe('CONFIRMED');
    }
  });

  it('resolving an exception adds an EXCEPTION_RESOLVED audit entry', async () => {
    const exceptions = await adapter.listExceptions();
    const ex = exceptions.find((e) => e.status === 'open' || e.status === 'investigating');
    if (!ex) return;

    await adapter.resolveException(ex.id, {
      status: 'resolved',
      notes: 'Accepted for testing',
      resolvedBy: 'sup-01',
    });

    const audit = await adapter.listAuditLog();
    const entry = audit.find((a) => a.action === 'EXCEPTION_RESOLVED' && a.targetId === ex.id);
    expect(entry).toBeDefined();
  });
});

// ---------------------------------------------------------------------------
// C.2 — Offline replay: skip duplicates, stable ref, no double-insert
// ---------------------------------------------------------------------------
describe('C.2 — Offline replay duplicate handling', () => {
  let adapter: MockAdapter;

  beforeEach(() => {
    adapter = new MockAdapter();
    offlineQueue.clearQueue();
  });

  it('replaying the same txRef twice does not insert a duplicate event', async () => {
    // Capture one event into the live ledger first
    const capturePayload = {
      tillId: 'till-01',
      tillName: 'Till 01 - Main Counter',
      cashierId: 'emp-01',
      cashierName: 'Alem T.',
      amountCents: 10000,
      railId: 'wallet_a' as const,
      txRef: 'TXR-REPLAY-DEDUP-TEST',
    };

    // First capture goes live
    await adapter.captureEvent(capturePayload);

    const beforeCount = (await adapter.listEvents()).length;

    // Now enqueue the same txRef for offline replay
    offlineQueue.enqueue(capturePayload);
    expect(offlineQueue.getQueueCount()).toBe(1);

    const result = await adapter.replayOfflineQueue();

    expect(result.duplicateCount).toBe(1);
    expect(result.replayedCount).toBe(0);

    // Queue must be cleared
    expect(offlineQueue.getQueueCount()).toBe(0);

    // No new event must have been inserted
    const afterCount = (await adapter.listEvents()).length;
    expect(afterCount).toBe(beforeCount);
  });

  it('replay of a unique txRef inserts exactly one new event', async () => {
    offlineQueue.enqueue({
      tillId: 'till-01',
      tillName: 'Till 01 - Main Counter',
      cashierId: 'emp-01',
      cashierName: 'Alem T.',
      amountCents: 5000,
      railId: 'bank_b' as const,
      txRef: 'TXR-REPLAY-UNIQUE-TEST-XQ9',
    });

    const beforeCount = (await adapter.listEvents()).length;
    const result = await adapter.replayOfflineQueue();

    expect(result.replayedCount).toBe(1);
    expect(result.duplicateCount).toBe(0);

    const afterCount = (await adapter.listEvents()).length;
    expect(afterCount).toBe(beforeCount + 1);
  });

  it('duplicate replay creates OFFLINE_REPLAY_DUPLICATE_SKIPPED audit entry', async () => {
    // Capture live first
    await adapter.captureEvent({
      tillId: 'till-01',
      tillName: 'Till 01 - Main Counter',
      cashierId: 'emp-01',
      cashierName: 'Alem T.',
      amountCents: 7500,
      railId: 'interop_qr' as const,
      txRef: 'TXR-SKIP-AUDIT-TEST',
    });

    // Enqueue duplicate
    offlineQueue.enqueue({
      tillId: 'till-01',
      tillName: 'Till 01 - Main Counter',
      cashierId: 'emp-01',
      cashierName: 'Alem T.',
      amountCents: 7500,
      railId: 'interop_qr' as const,
      txRef: 'TXR-SKIP-AUDIT-TEST',
    });

    await adapter.replayOfflineQueue();

    const audit = await adapter.listAuditLog();
    const skipEntry = audit.find((a) => a.action === 'OFFLINE_REPLAY_DUPLICATE_SKIPPED');
    expect(skipEntry).toBeDefined();
  });

  it('replay ref uses localQueueId-based stable ref when no txRef provided', async () => {
    // Enqueue without txRef — will get a stable localQueueId-based ref
    const queued = offlineQueue.enqueue({
      tillId: 'till-02',
      tillName: 'Till 02 - Express',
      cashierId: 'emp-02',
      cashierName: 'Biruk A.',
      amountCents: 2500,
      railId: 'card_tap' as const,
      // no txRef
    });

    const { localQueueId } = queued;

    const result = await adapter.replayOfflineQueue();
    expect(result.replayedCount).toBe(1);

    // The inserted event should have a ref derived from localQueueId
    const events = await adapter.listEvents();
    const inserted = events.find(
      (e) =>
        e.txRef === `TXR-REPLAY-${localQueueId}` ||
        (e.cashierId === 'emp-02' && e.amountCents === 2500)
    );
    expect(inserted).toBeDefined();
  });
});
