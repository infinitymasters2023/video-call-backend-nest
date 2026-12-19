import {
  OTP_MAX_ATTEMPTS,
  OTP_MAX_SENDS_PER_HOUR,
  OTP_RESEND_COOLDOWN_MS,
  loginotpservice,
} from './otp.service';

const MOBILE = '+91 98765 43210';
const T0 = Date.UTC(2026, 0, 1);
const in5min = (now: number) => new Date(now + 5 * 60 * 1000);

describe('loginotpservice', () => {
  let otp: loginotpservice;

  beforeEach(() => {
    otp = new loginotpservice();
  });

  it('accepts the right code once', () => {
    otp.storeOtp(MOBILE, '123456', in5min(T0), T0);
    expect(otp.check(MOBILE, '123456', T0 + 1000)).toEqual({ ok: true });
    expect(otp.check(MOBILE, '123456', T0 + 2000)).toEqual({ ok: false, reason: 'missing' });
  });

  it('matches on the last ten digits, whatever the formatting', () => {
    otp.storeOtp('9876543210', '123456', in5min(T0), T0);
    expect(otp.check(MOBILE, ' 123456 ', T0)).toEqual({ ok: true });
  });

  it('rejects an expired code and forgets it', () => {
    otp.storeOtp(MOBILE, '123456', in5min(T0), T0);
    const late = T0 + 6 * 60 * 1000;
    expect(otp.check(MOBILE, '123456', late)).toEqual({ ok: false, reason: 'expired' });
    expect(otp.check(MOBILE, '123456', late)).toEqual({ ok: false, reason: 'missing' });
  });

  it(`destroys the code after ${OTP_MAX_ATTEMPTS} wrong guesses`, () => {
    otp.storeOtp(MOBILE, '123456', in5min(T0), T0);
    for (let i = 1; i < OTP_MAX_ATTEMPTS; i++) {
      expect(otp.check(MOBILE, '000000', T0)).toEqual({ ok: false, reason: 'invalid' });
    }
    expect(otp.check(MOBILE, '000000', T0)).toEqual({ ok: false, reason: 'locked' });
    // Even the right code is useless now.
    expect(otp.check(MOBILE, '123456', T0)).toEqual({ ok: false, reason: 'missing' });
  });

  it('makes a resend wait for the cooldown', () => {
    otp.storeOtp(MOBILE, '123456', in5min(T0), T0);
    expect(otp.resendWaitSeconds(MOBILE, T0)).toBe(OTP_RESEND_COOLDOWN_MS / 1000);
    expect(otp.resendWaitSeconds(MOBILE, T0 + OTP_RESEND_COOLDOWN_MS)).toBe(0);
    expect(otp.resendWaitSeconds('9999999999', T0)).toBe(0);
  });

  it('does not reset the cooldown when a code is burned by guessing', () => {
    otp.storeOtp(MOBILE, '123456', in5min(T0), T0);
    for (let i = 0; i < OTP_MAX_ATTEMPTS; i++) otp.check(MOBILE, '000000', T0);
    expect(otp.resendWaitSeconds(MOBILE, T0 + 1000)).toBeGreaterThan(0);
  });

  it(`caps sends at ${OTP_MAX_SENDS_PER_HOUR} an hour`, () => {
    let now = T0;
    for (let i = 0; i < OTP_MAX_SENDS_PER_HOUR; i++) {
      expect(otp.resendWaitSeconds(MOBILE, now)).toBe(0);
      otp.storeOtp(MOBILE, '123456', in5min(now), now);
      now += OTP_RESEND_COOLDOWN_MS;
    }
    // Cooldown has passed, but the hourly cap still holds until the first
    // send is an hour old.
    const wait = otp.resendWaitSeconds(MOBILE, now);
    expect(wait).toBe((T0 + 60 * 60 * 1000 - now) / 1000);
    expect(otp.resendWaitSeconds(MOBILE, T0 + 60 * 60 * 1000)).toBe(0);
  });
});
