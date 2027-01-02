import { JwtService } from '@nestjs/jwt';
import { AuthService } from './auth.service';

/** One account, one device: only the newest sign-in is valid. */
describe('AuthService sign-in on one device', () => {
  let row: any;
  let auth: AuthService;
  let hasColumn: boolean;
  const jwt = new JwtService({ secret: 'unit-test-secret' });

  beforeEach(() => {
    hasColumn = true;
    row = { UserID: 7, IsActive: true, SessionID: null };
    let n = 0;
    const users = {
      toPublic: () => ({ userId: 7 }),
      verifyLocalLogin: () => Promise.resolve(row),
      findById: () => Promise.resolve(hasColumn ? { ...row } : { UserID: 7, IsActive: true }),
      startSession: () => Promise.resolve(hasColumn ? (row.SessionID = `s${++n}`) : null),
    };
    auth = Object.create(AuthService.prototype) as AuthService;
    Object.assign(auth, { users, jwt, replacedListeners: [] });
  });

  const signIn = async () => (await auth.loginWithPassword('a@b.c', 'x'))!.access_token;

  it('ends the first device when a second one signs in', async () => {
    const told = jest.fn();
    auth.onSessionReplaced(told);
    const desktop = await signIn();
    expect(await auth.resolveToken(desktop)).toBeTruthy();

    const mobile = await signIn();
    expect(await auth.checkToken(desktop)).toEqual({ record: null, elsewhere: true });
    expect(await auth.resolveToken(mobile)).toBeTruthy();
    expect(told).toHaveBeenLastCalledWith(7, 's2');
  });

  it('keeps a sign-in from before the rule until the account signs in again', async () => {
    const old = jwt.sign({ userId: 7 });
    expect(await auth.resolveToken(old)).toBeTruthy();
    await signIn();
    expect(await auth.checkToken(old)).toEqual({ record: null, elsewhere: true });
  });

  it('keeps sign-in working when the database cannot store it', async () => {
    hasColumn = false;
    expect(await auth.resolveToken(await signIn())).toBeTruthy();
  });

  it('refuses a forged token and a disabled account', async () => {
    const forged = new JwtService({ secret: 'other' }).sign({ userId: 7, sid: 's1' });
    expect(await auth.resolveToken(forged)).toBeNull();
    const token = await signIn();
    row.IsActive = false;
    expect(await auth.checkToken(token)).toEqual({ record: null, elsewhere: false });
  });
});
