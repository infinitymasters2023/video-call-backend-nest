import { MeetingAccessService } from './meeting-access.service';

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
      expect(await access.guestAccess('r', token)).toBe('signin');
    }
    expect(resolveToken).not.toHaveBeenCalled();
  });

  it('asks again when the sign-in is expired, forged or disabled', async () => {
    expect(await access.guestAccess('r', 'bad')).toBe('signin');
  });

  it('lets a signed-in account ask to join', async () => {
    resolveToken.mockResolvedValue({ UserID: 1 });
    expect(await access.guestAccess('r', 'good')).toBe('ok');
  });

  it('lets a ticket customer in without an account, also after a restart', async () => {
    access.rememberTicketRoom('t');
    expect(await access.guestAccess('t', undefined)).toBe('ok');
    findByRoomId.mockResolvedValue({ MeetingType: 'agent' });
    expect(await access.guestAccess('older', undefined)).toBe('ok');
  });

  it('does not let anyone in when the sign-in cannot be checked', async () => {
    resolveToken.mockRejectedValue(new Error('db down'));
    expect(await access.guestAccess('r', 'good')).toBe('unavailable');
  });
});
