/* eslint-disable prettier/prettier */
import { Injectable } from '@nestjs/common';

@Injectable()
export class OtpService {
  private otp: string;

  setOtp(otp: string) {
    this.otp = otp;
  }
  setprofileOtp(otp: string) {
    this.otp = otp;
  }

  getOtp(): string {
    return this.otp;
  }
}

/** Wrong guesses allowed before a mobile OTP is thrown away. */
export const OTP_MAX_ATTEMPTS = 5;
/** Minimum gap between two codes sent to the same number. */
export const OTP_RESEND_COOLDOWN_MS = 45_000;
/** Most codes one number can be sent in an hour (caps guesses per hour too). */
export const OTP_MAX_SENDS_PER_HOUR = 5;
const HOUR_MS = 60 * 60 * 1000;

export type OtpCheck =
  | { ok: true }
  | { ok: false; reason: 'missing' | 'expired' | 'invalid' | 'locked' };

type StoredOtp = { otp: string; expiresAt: Date; issuedAt: number; attempts: number };

/**
 * One-time codes for mobile sign-in and for attaching a mobile to a profile.
 *
 * A code used to survive any number of wrong guesses, so all 900,000 could be
 * tried inside its five minutes. Now it is destroyed after OTP_MAX_ATTEMPTS
 * misses, and a new one cannot be requested more often than the cooldown.
 */
@Injectable()
export class loginotpservice {
  private otpStore: Map<string, StoredOtp> = new Map();
  /**
   * When codes went to each number in the last hour. Kept apart from the codes
   * themselves so that burning a code (by guessing wrong) does not reset the
   * cooldown and buy a fresh set of guesses.
   */
  private sendLog: Map<string, number[]> = new Map();

  private normalizeMobile(mobile: string | number): string {
    return String(mobile ?? '')
      .trim()
      .replace(/\D/g, '')
      .slice(-10);
  }

  /** Drop expired codes and old send records, so the maps do not grow forever. */
  private prune(now = Date.now()) {
    for (const [key, entry] of this.otpStore) {
      if (entry.expiresAt.getTime() < now) this.otpStore.delete(key);
    }
    for (const [key, times] of this.sendLog) {
      const recent = times.filter((t) => now - t < HOUR_MS);
      if (recent.length) this.sendLog.set(key, recent);
      else this.sendLog.delete(key);
    }
  }

  storeOtp(mobile: string | number, otp: string, expiresAt: Date, now = Date.now()) {
    const key = this.normalizeMobile(mobile);
    if (!key) {
      return;
    }
    this.prune(now);
    this.otpStore.set(key, { otp: String(otp), expiresAt, issuedAt: now, attempts: 0 });
    this.sendLog.set(key, [...(this.sendLog.get(key) ?? []), now]);
  }

  /** Seconds before another code may be sent to this number (0 = now). */
  resendWaitSeconds(mobile: string | number, now = Date.now()): number {
    const times = (this.sendLog.get(this.normalizeMobile(mobile)) ?? []).filter(
      (t) => now - t < HOUR_MS,
    );
    if (!times.length) return 0;

    let until = times[times.length - 1] + OTP_RESEND_COOLDOWN_MS;
    if (times.length >= OTP_MAX_SENDS_PER_HOUR) {
      until = Math.max(until, times[times.length - OTP_MAX_SENDS_PER_HOUR] + HOUR_MS);
    }
    const wait = until - now;
    return wait > 0 ? Math.ceil(wait / 1000) : 0;
  }

  /**
   * Check a code. A correct one is consumed; a wrong one counts against the
   * limit, and the code is destroyed when the limit is reached.
   */
  check(mobile: string | number, supplied: unknown, now = Date.now()): OtpCheck {
    const key = this.normalizeMobile(mobile);
    const entry = key ? this.otpStore.get(key) : undefined;
    if (!entry) return { ok: false, reason: 'missing' };

    if (entry.expiresAt.getTime() < now) {
      this.otpStore.delete(key);
      return { ok: false, reason: 'expired' };
    }

    if (String(supplied ?? '').trim() !== entry.otp) {
      entry.attempts += 1;
      if (entry.attempts >= OTP_MAX_ATTEMPTS) {
        this.otpStore.delete(key);
        return { ok: false, reason: 'locked' };
      }
      return { ok: false, reason: 'invalid' };
    }

    this.otpStore.delete(key);
    return { ok: true };
  }

  // No getter for the stored code on purpose: every check goes through
  // check(), so none can skip the attempt limit.

  removeStoredOtp(mobile: string | number) {
    const key = this.normalizeMobile(mobile);
    if (!key) {
      return;
    }
    this.otpStore.delete(key);
  }
}

@Injectable()
export class EmailOtpService {
  private otpStore: Map<string, string> = new Map();

  setEmailOtp(key: string, value: string): void {
    this.otpStore.set(key, value);
  }

  getEmailOtp(key: string): string | undefined {
    return this.otpStore.get(key);
  }

  deleteEmailOtp(key: string): void {
    this.otpStore.delete(key);
  }
}
