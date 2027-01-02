import { ConfigService } from '@nestjs/config';
import { Server, Socket } from 'socket.io';
import { RoomKeysService } from 'src/meeting/room-keys.service';
import { MeetingAccessService } from 'src/meeting/meeting-access.service';
import { SignalingGateway } from './signaling.gateway';

/**
 * Just enough of Socket.IO for the gateway: rooms, per-socket rooms, and
 * emits that land in each socket's inbox. Every socket sits in a room named
 * after its own id, as in Socket.IO, so `to(socketId)` reaches it.
 */
class FakeHub {
  rooms = new Map<string, Set<string>>();
  sockets = new Map<string, FakeSocket>();

  server = {
    sockets: { adapter: { rooms: this.rooms }, sockets: this.sockets },
    to: (target: string) => ({
      emit: (event: string, data?: unknown) => this.deliver(target, event, data),
    }),
    in: (target: string) => ({
      emit: (event: string, data?: unknown) => this.deliver(target, event, data),
    }),
  };

  deliver(target: string, event: string, data: unknown, exceptId?: string) {
    for (const id of this.rooms.get(target) ?? []) {
      if (id !== exceptId) this.sockets.get(id)?.inbox.push({ event, data });
    }
  }

  connect(id: string): FakeSocket {
    return new FakeSocket(id, this);
  }
}

class FakeSocket {
  rooms = new Set<string>();
  inbox: Array<{ event: string; data: any }> = [];
  disconnected = false;

  constructor(
    public id: string,
    private hub: FakeHub,
  ) {
    hub.sockets.set(id, this);
    this.join(id);
  }

  join(room: string) {
    this.rooms.add(room);
    if (!this.hub.rooms.has(room)) this.hub.rooms.set(room, new Set());
    this.hub.rooms.get(room)!.add(this.id);
  }

  leave(room: string) {
    this.rooms.delete(room);
    const members = this.hub.rooms.get(room);
    members?.delete(this.id);
    if (members && !members.size) this.hub.rooms.delete(room);
  }

  emit(event: string, data?: unknown) {
    this.inbox.push({ event, data });
  }

  to(target: string) {
    return {
      emit: (event: string, data?: unknown) =>
        this.hub.deliver(target, event, data, this.id),
    };
  }

  disconnect() {
    this.disconnected = true;
  }

  /** Payloads of every `event` this socket received. */
  got(event: string): any[] {
    return this.inbox.filter((m) => m.event === event).map((m) => m.data);
  }

  get asSocket(): Socket {
    return this as unknown as Socket;
  }
}

const ROOM = 'room-a';
const OTHER_ROOM = 'room-b';

describe('SignalingGateway', () => {
  let keys: RoomKeysService;
  let hub: FakeHub;
  let gateway: SignalingGateway;
  let guestAccess: jest.Mock;

  beforeEach(() => {
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    keys = new RoomKeysService(
      new ConfigService({ JWT_SECRET: 'unit-test-secret-0123456789abcdef' }),
    );
    hub = new FakeHub();
    guestAccess = jest.fn().mockResolvedValue('ok');
    gateway = new SignalingGateway(keys, { guestAccess } as unknown as MeetingAccessService);
    gateway.server = hub.server as unknown as Server;
  });

  afterEach(() => jest.restoreAllMocks());

  function joinAsHost(id: string, roomId = ROOM): FakeSocket {
    const sock = hub.connect(id);
    void gateway.handleJoin(
      { roomId, userName: id, isAdmin: true, hostKey: keys.hostKeyFor(roomId) },
      sock.asSocket,
    );
    return sock;
  }

  /** Knock, get admitted by `host`, then join with the pass. */
  async function joinAsGuest(id: string, host: FakeSocket, roomId = ROOM): Promise<FakeSocket> {
    const sock = hub.connect(id);
    await gateway.handleRequestJoin({ roomId, userName: id }, sock.asSocket);
    gateway.handleAdmitUser({ targetId: id }, host.asSocket);
    const [{ admitPass }] = sock.got('join-approved');
    await gateway.handleJoin({ roomId, userName: id, admitPass }, sock.asSocket);
    return sock;
  }

  describe('join-room', () => {
    it('makes a socket host when it presents the room host key', async () => {
      const host = joinAsHost('host');
      expect(host.rooms.has(ROOM)).toBe(true);
      expect((host as any).isAdmin).toBe(true);
      expect(host.got('join-waiting')).toHaveLength(0);
    });

    it('turns a host claim without the key into a knock', async () => {
      const faker = hub.connect('faker');
      await gateway.handleJoin({ roomId: ROOM, userName: 'faker', isAdmin: true }, faker.asSocket);

      expect(faker.rooms.has(ROOM)).toBe(false);
      expect((faker as any).isAdmin).toBe(false);
      expect(faker.got('join-waiting')).toEqual([{ roomId: ROOM, adminPresent: false }]);
    });

    it("refuses another room's host key", async () => {
      const faker = hub.connect('faker');
      await gateway.handleJoin(
        { roomId: ROOM, userName: 'faker', isAdmin: true, hostKey: keys.hostKeyFor(OTHER_ROOM) },
        faker.asSocket,
      );
      expect(faker.rooms.has(ROOM)).toBe(false);
      expect(faker.got('join-waiting')).toHaveLength(1);
    });

    it('sends a guest without an admit pass to the waiting room, and tells the host', async () => {
      const host = joinAsHost('host');
      const guest = hub.connect('guest');
      await gateway.handleJoin({ roomId: ROOM, userName: 'guest' }, guest.asSocket);

      expect(guest.rooms.has(ROOM)).toBe(false);
      expect(guest.got('join-waiting')).toEqual([{ roomId: ROOM, adminPresent: true }]);
      expect(host.got('join-request')).toEqual([
        { socketId: 'guest', userName: 'guest', mode: 'video' },
      ]);
    });

    it('lets an admitted guest in with the pass, as a guest', async () => {
      const host = joinAsHost('host');
      const guest = await joinAsGuest('guest', host);

      expect(guest.rooms.has(ROOM)).toBe(true);
      expect((guest as any).isAdmin).toBe(false);
      expect(host.got('user-joined')).toEqual([
        expect.objectContaining({ socketId: 'guest', isAdmin: false }),
      ]);
    });

    it('keeps the guest a guest even if it claims host alongside its pass', async () => {
      const host = joinAsHost('host');
      const guest = hub.connect('guest');
      await gateway.handleRequestJoin({ roomId: ROOM, userName: 'guest' }, guest.asSocket);
      gateway.handleAdmitUser({ targetId: 'guest' }, host.asSocket);
      const [{ admitPass }] = guest.got('join-approved');

      await gateway.handleJoin(
        { roomId: ROOM, userName: 'guest', admitPass, isAdmin: true },
        guest.asSocket,
      );
      expect(guest.rooms.has(ROOM)).toBe(true);
      expect((guest as any).isAdmin).toBe(false);
    });

    it('accepts the same pass again after a reconnect (new socket id)', async () => {
      const host = joinAsHost('host');
      const first = await joinAsGuest('guest', host);
      const [{ admitPass }] = first.got('join-approved');

      const again = hub.connect('guest-reconnected');
      await gateway.handleJoin({ roomId: ROOM, userName: 'guest', admitPass }, again.asSocket);
      expect(again.rooms.has(ROOM)).toBe(true);
    });

    it('does not accept a pass issued for another room', async () => {
      const hostB = joinAsHost('host-b', OTHER_ROOM);
      const guest = await joinAsGuest('guest', hostB, OTHER_ROOM);
      const [{ admitPass }] = guest.got('join-approved');

      const sneaky = hub.connect('sneaky');
      await gateway.handleJoin({ roomId: ROOM, userName: 'sneaky', admitPass }, sneaky.asSocket);
      expect(sneaky.rooms.has(ROOM)).toBe(false);
      expect(sneaky.got('join-waiting')).toHaveLength(1);
    });
  });

  describe('admit-user / deny-user', () => {
    it('ignores admit-user from a socket that is not host', async () => {
      const host = joinAsHost('host');
      const guest = await joinAsGuest('guest', host);
      const knocker = hub.connect('knocker');
      await gateway.handleRequestJoin({ roomId: ROOM, userName: 'knocker' }, knocker.asSocket);

      gateway.handleAdmitUser({ targetId: 'knocker' }, guest.asSocket);
      expect(knocker.got('join-approved')).toHaveLength(0);
    });

    it('does not let a host admit someone into a different room', async () => {
      const hostA = joinAsHost('host-a', ROOM);
      joinAsHost('host-b', OTHER_ROOM);
      const knocker = hub.connect('knocker');
      await gateway.handleRequestJoin({ roomId: OTHER_ROOM, userName: 'knocker' }, knocker.asSocket);

      gateway.handleAdmitUser({ roomId: OTHER_ROOM, targetId: 'knocker' }, hostA.asSocket);
      gateway.handleAdmitUser({ targetId: 'knocker' }, hostA.asSocket);
      expect(knocker.got('join-approved')).toHaveLength(0);
    });

    it('only denies someone actually knocking on the host room', async () => {
      const host = joinAsHost('host');
      const guest = await joinAsGuest('guest', host);

      gateway.handleDenyUser({ targetId: 'guest' }, host.asSocket);
      expect(guest.got('join-denied')).toHaveLength(0);
    });
  });

  describe('host-only actions', () => {
    it('lets the host kick a member of their own room', async () => {
      jest.useFakeTimers();
      try {
        const host = joinAsHost('host');
        const guest = await joinAsGuest('guest', host);

        gateway.handleKickUser({ roomId: ROOM, targetId: 'guest' }, host.asSocket);
        jest.runAllTimers();
        expect(guest.got('kick-user')).toHaveLength(1);
        expect(guest.disconnected).toBe(true);
      } finally {
        jest.useRealTimers();
      }
    });

    it('refuses kick-user from a guest', async () => {
      const host = joinAsHost('host');
      const guest = await joinAsGuest('guest', host);

      gateway.handleKickUser({ roomId: ROOM, targetId: 'host' }, guest.asSocket);
      expect(host.got('kick-user')).toHaveLength(0);
    });

    it('cannot reach into another room (kick, mute, end)', async () => {
      const hostA = joinAsHost('host-a', ROOM);
      const hostB = joinAsHost('host-b', OTHER_ROOM);
      const guestB = await joinAsGuest('guest-b', hostB, OTHER_ROOM);

      gateway.handleKickUser({ roomId: OTHER_ROOM, targetId: 'guest-b' }, hostA.asSocket);
      gateway.handleMuteRequest({ roomId: OTHER_ROOM, targetId: 'guest-b' }, hostA.asSocket);
      gateway.handleEndMeeting({ roomId: OTHER_ROOM }, hostA.asSocket);

      expect(guestB.got('kick-user')).toHaveLength(0);
      expect(guestB.got('mute-request')).toHaveLength(0);
      expect(guestB.got('meeting-ended')).toHaveLength(0);
      // end-meeting acts on the sender's own room, whatever the payload says.
      expect(hostA.got('meeting-ended')).toEqual([{ roomId: ROOM, reason: 'admin-ended' }]);
    });

    it('ignores switch-camera from a guest that says it is admin', async () => {
      const host = joinAsHost('host');
      const guest = await joinAsGuest('guest', host);
      const other = await joinAsGuest('other', host);

      gateway.handleSwitchCamera({ isAdmin: true, targetId: 'other' }, guest.asSocket);
      expect(other.got('switch-camera')).toHaveLength(0);

      gateway.handleSwitchCamera({ targetId: 'other' }, host.asSocket);
      expect(other.got('switch-camera')).toHaveLength(1);
    });
  });

  describe('recording notice', () => {
    const last = (s: FakeSocket) => s.got('recording-state').at(-1)?.recorders;

    it('tells the whole room when someone starts and stops, and no other room', async () => {
      const host = joinAsHost('host');
      const guest = await joinAsGuest('guest', host);
      const other = joinAsHost('other', OTHER_ROOM);

      gateway.handleRecording({ on: true }, host.asSocket);
      expect(last(guest)).toEqual([{ socketId: 'host', userName: 'host' }]);
      gateway.handleRecording({ on: false }, host.asSocket);
      expect(last(guest)).toEqual([]);
      expect(other.got('recording-state')).toHaveLength(0);
    });

    it('tells someone who joins while a recording is running', async () => {
      const host = joinAsHost('host');
      gateway.handleRecording({ on: true }, host.asSocket);
      const guest = await joinAsGuest('guest', host);
      expect(last(guest)).toEqual([{ socketId: 'host', userName: 'host' }]);
    });

    it('clears the notice when the recorder leaves', async () => {
      const host = joinAsHost('host');
      const guest = await joinAsGuest('guest', host);
      gateway.handleRecording({ on: true }, host.asSocket);
      host.leave(ROOM);
      gateway.handleDisconnect(host.asSocket);
      expect(last(guest)).toEqual([]);
    });

    it('ignores a socket still in the waiting room', async () => {
      const host = joinAsHost('host');
      const knocker = hub.connect('knocker');
      await gateway.handleRequestJoin({ roomId: ROOM, userName: 'knocker' }, knocker.asSocket);
      gateway.handleRecording({ on: true }, knocker.asSocket);
      expect(host.got('recording-state')).toHaveLength(0);
    });
  });

  describe('relays', () => {
    it('relays nothing from a socket still in the waiting room', async () => {
      const host = joinAsHost('host');
      const knocker = hub.connect('knocker');
      await gateway.handleRequestJoin({ roomId: ROOM, userName: 'knocker' }, knocker.asSocket);

      gateway.handleOffer({ targetId: 'host', sdp: 'x' }, knocker.asSocket);
      gateway.handleMicToggle({ muted: true }, knocker.asSocket);
      expect(host.got('offer')).toHaveLength(0);
      expect(host.got('toggle-mic')).toHaveLength(0);
    });

    it('keeps WebRTC signalling inside the sender room', async () => {
      const hostA = joinAsHost('host-a', ROOM);
      const guestA = await joinAsGuest('guest-a', hostA);
      const hostB = joinAsHost('host-b', OTHER_ROOM);

      gateway.handleOffer({ targetId: 'host-b', sdp: 'x' }, guestA.asSocket);
      expect(hostB.got('offer')).toHaveLength(0);

      gateway.handleOffer({ targetId: 'host-a', sdp: 'x' }, guestA.asSocket);
      expect(hostA.got('offer')).toEqual([
        { targetId: 'host-a', sdp: 'x', senderId: 'guest-a' },
      ]);
    });
  });

  describe('who may ask to join', () => {
    const knock = async (reason: string) => {
      guestAccess.mockResolvedValue(reason);
      const host = joinAsHost('host');
      const guest = hub.connect('guest');
      (guest as any).handshake = { auth: { token: 'tok' } };
      await gateway.handleRequestJoin({ roomId: ROOM, userName: 'guest' }, guest.asSocket);
      return { host, guest };
    };

    it('passes the sign-in of the socket to the check', async () => {
      await knock('ok');
      expect(guestAccess).toHaveBeenCalledWith(ROOM, 'tok');
    });

    it.each(['signin', 'unavailable'])('refuses a participant (%s) without telling the host', async (reason) => {
      const { host, guest } = await knock(reason);
      expect(guest.got('join-refused')).toEqual([{ roomId: ROOM, reason }]);
      expect(guest.got('join-waiting')).toHaveLength(0);
      expect(host.got('join-request')).toHaveLength(0);

      // The host cannot let them in by id either: they are not waiting.
      gateway.handleAdmitUser({ targetId: 'guest' }, host.asSocket);
      expect(guest.got('join-approved')).toHaveLength(0);
    });

    it('checks a join-room without a pass the same way', async () => {
      guestAccess.mockResolvedValue('signin');
      const guest = hub.connect('guest');
      await gateway.handleJoin({ roomId: ROOM, userName: 'guest' }, guest.asSocket);
      expect(guest.rooms.has(ROOM)).toBe(false);
      expect(guest.got('join-refused')).toHaveLength(1);
    });

    it('does not check a host with the room key', async () => {
      joinAsHost('host');
      expect(guestAccess).not.toHaveBeenCalled();
    });
  });

  it('takes an older device out when its account signs in again, except from a ticket call', () => {
    jest.useFakeTimers();
    let tell: (userId: number, sid: string) => void = () => undefined;
    Object.assign((gateway as any).access, {
      onSessionReplaced: (fn: typeof tell) => (tell = fn),
      isReplaced: (token: string, userId: number, sid: string) =>
        token.startsWith(`${userId}:`) && token !== `${userId}:${sid}`,
      isTicketRoom: (roomId: string) => roomId === OTHER_ROOM,
    });
    gateway.afterInit();
    const device = (id: string, token: string, roomId = ROOM) => {
      const sock = joinAsHost(id, roomId);
      (sock as any).handshake = { auth: { token } };
      return sock;
    };
    const old = device('old', '1:a');
    const current = device('new', '1:b');
    const someoneElse = device('else', '2:a');
    const ticket = device('ticket', '1:a', OTHER_ROOM);

    tell(1, 'b');
    jest.runAllTimers();
    jest.useRealTimers();

    expect(old.got('signed-in-elsewhere')).toHaveLength(1);
    expect(old.disconnected).toBe(true);
    expect([current, someoneElse, ticket].map((s) => s.disconnected)).toEqual([false, false, false]);
  });
});
