import {describe, expect, it} from 'vitest';
import {NETWORK_CONFIG} from '../../src/config/network.config';
import {MockTransport} from './mock.transport';

const BUCKET = 'test';

function clockedTransport() {
  const clock = {now: 1_000};
  const transport = new MockTransport(() => clock.now);
  return {clock, transport, queue: transport.matchmaking};
}

describe('Matchmaking queue', () => {
  it('lets only one of two racing claimers win a ticket', async () => {
    const {queue} = clockedTransport();
    await queue.publishTicket(BUCKET, 'waiter', 'ROOM1');
    const results = await Promise.all([
      queue.claimTicket(BUCKET, 'first'),
      queue.claimTicket(BUCKET, 'second'),
    ]);
    expect(results.filter(Boolean)).toHaveLength(1);
    expect(queue.tickets.get(BUCKET)?.claimedBy).toBe('first');
  });

  it('does not let a stale ticket be claimed, and allows replacing it', async () => {
    const {clock, queue} = clockedTransport();
    await queue.publishTicket(BUCKET, 'waiter', 'ROOM1');
    clock.now += NETWORK_CONFIG.ticketStaleMs;
    expect(await queue.claimTicket(BUCKET, 'late')).toBeNull();
    expect(await queue.publishTicket(BUCKET, 'next', 'ROOM2')).toBe(true);
  });

  it('protects a waiting ticket from being replaced or removed by another room', async () => {
    const {queue} = clockedTransport();
    await queue.publishTicket(BUCKET, 'waiter', 'ROOM1');
    expect(await queue.publishTicket(BUCKET, 'other', 'ROOM2')).toBe(false);
    await queue.removeTicket(BUCKET, 'ROOM2');
    expect(await queue.refreshTicket(BUCKET, 'ROOM2')).toBeNull();
    expect(queue.tickets.get(BUCKET)?.roomCode).toBe('ROOM1');
    await queue.removeTicket(BUCKET, 'ROOM1');
    expect(queue.tickets.has(BUCKET)).toBe(false);
  });
});
