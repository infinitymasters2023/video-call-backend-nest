import { MeetingAccessService } from './meeting-access.service';

const ROOM = '445c9fa8-c2a6-4043-90a7-fec3a0965513';
const TICKET = '11111111-c2a6-4043-90a7-fec3a0965513';
const OLDER = '22222222-c2a6-4043-90a7-fec3a0965513';

describe('MeetingAccessService', () => {
  const resolveToken = jest.fn();
  const findByRoomId = jest.fn();
  let access: MeetingAccessService;

  beforeEach(() => {
    resolveToken.mockReset().mockResolvedValue(null);
    findByRoomId.mockReset().mockResolvedValue(null);
    access = new MeetingAccessService({ resolveToken } as any, { findByRoomId } as any);
    jest.spyOn((access as any).logger, 'error').mockImplementation(() => undefined);
  });

  it('asks somebody without an account to sign in', async () => {
    for (const token of [undefined, '', 5, {}]) {
      expect(await access.guestAccess(ROOM, token)).toBe('signin');
    }
    expect(resolveToken).not.toHaveBeenCalled();
  });

  it('asks again when the sign-in is expired, forged or disabled', async () => {
    expect(await access.guestAccess(ROOM, 'bad')).toBe('signin');
  });

  it('lets a signed-in account ask to join', async () => {
    resolveToken.mockResolvedValue({ UserID: 1 });
    expect(await access.guestAccess(ROOM, 'good')).toBe('ok');
  });

  it('lets a ticket customer in without an account, also after a restart', async () => {
    access.rememberTicketRoom(TICKET);
    expect(await access.guestAccess(TICKET, undefined)).toBe('ok');
    findByRoomId.mockResolvedValue({ MeetingType: 'agent' });
    expect(await access.guestAccess(OLDER, undefined)).toBe('ok');
  });

  it('does not let anyone in when the sign-in cannot be checked', async () => {
    resolveToken.mockRejectedValue(new Error('db down'));
    expect(await access.guestAccess(ROOM, 'good')).toBe('unavailable');
  });

  it('refuses something that is not a meeting id, whoever asks', async () => {
    resolveToken.mockResolvedValue({ UserID: 1 });
    for (const id of ['abc', '445c9fa8-c2a6-4043-907a7-fec3a0965513', `${ROOM} `]) {
      expect(await access.guestAccess(id, 'good')).toBe('badroom');
    }
  });
});
