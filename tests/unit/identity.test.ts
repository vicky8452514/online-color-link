import {describe, expect, it} from 'vitest';
import type {PlayerRole} from '../../src/core/types';
import {RoomService} from '../../src/network/room.service';
import {MockTransport} from './mock.transport';

class IdentityTransport extends MockTransport {
  constructor(private readonly playerId: string | null) {
    super();
  }

  public async resolvePlayerId(): Promise<string | null> {
    return this.playerId;
  }
}

async function createAndJoin(transport: MockTransport) {
  const host = new RoomService(transport);
  const guest = new RoomService(transport);
  const created = await host.createRoom('Host', 'standard');
  if (!created.ok) throw new Error(created.error);
  const joined = await guest.joinRoom(created.room.roomCode, 'Guest');
  if (!joined.ok) throw new Error(joined.error);
  return {code: created.room.roomCode, players: joined.room.players, host, guest};
}

describe('Player identity', () => {
  it('uses the backend identity as the player id', async () => {
    const {players, host, guest} = await createAndJoin(new IdentityTransport('uid-1'));
    expect(players.host?.id).toBe('uid-1');
    expect(players.guest?.id).toBe('uid-1');
    expect(host.getContext()?.playerId).toBe('uid-1');
    expect(guest.getContext()?.playerId).toBe('uid-1');
  });

  it.each([
    ['resolves to null', () => new IdentityTransport(null)],
    ['is absent', () => new MockTransport()],
  ])('falls back to distinct local ids when the backend identity %s', async (_label, create) => {
    const {players} = await createAndJoin(create());
    expect(players.host?.id).toMatch(/^p_/);
    expect(players.guest?.id).toMatch(/^p_/);
    expect(players.host?.id).not.toBe(players.guest?.id);
  });

  it.each<PlayerRole>(['host', 'guest'])(
    'reconnects the saved %s seat when both seats share one id',
    async (role) => {
      const transport = new IdentityTransport('uid-1');
      const {code} = await createAndJoin(transport);
      const reloaded = new RoomService(transport);
      const result = await reloaded.joinRoom(code, '', 'uid-1', role);
      expect(result.ok && result.role).toBe(role);
    },
  );
});
