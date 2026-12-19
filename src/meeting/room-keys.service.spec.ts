import { ConfigService } from '@nestjs/config';
import { ADMIT_PASS_TTL_MS, RoomKeysService } from './room-keys.service';

const SECRET = 'unit-test-secret-0123456789abcdef';

function keysWith(settings: Record<string, string>) {
  return new RoomKeysService(new ConfigService(settings));
}

describe('RoomKeysService', () => {
  const keys = keysWith({ JWT_SECRET: SECRET });

  describe('host keys', () => {
    it('accepts the key it issued for that room', () => {
      expect(keys.isHostKey('room-a', keys.hostKeyFor('room-a'))).toBe(true);
    });

    it('is stable, so a host link keeps working across restarts', () => {
      expect(keysWith({ JWT_SECRET: SECRET }).hostKeyFor('room-a')).toBe(
        keys.hostKeyFor('room-a'),
      );
    });

    it("rejects another room's key, a tampered key and non-strings", () => {
      const key = keys.hostKeyFor('room-a');
      const flipped = (key[0] === 'A' ? 'B' : 'A') + key.slice(1);
      expect(keys.isHostKey('room-b', key)).toBe(false);
      expect(keys.isHostKey('room-a', flipped)).toBe(false);
      expect(keys.isHostKey('room-a', key.slice(1))).toBe(false);
      expect(keys.isHostKey('room-a', '')).toBe(false);
      expect(keys.isHostKey('room-a', undefined)).toBe(false);
      expect(keys.isHostKey('room-a', { key })).toBe(false);
    });

    it('depends on the secret', () => {
      const other = keysWith({ JWT_SECRET: 'a-different-secret-0123456789' });
      expect(other.isHostKey('room-a', keys.hostKeyFor('room-a'))).toBe(false);
    });

    it('prefers ROOM_KEY_SECRET when set', () => {
      const own = keysWith({ JWT_SECRET: SECRET, ROOM_KEY_SECRET: 'room-key-secret-0123456789' });
      expect(own.hostKeyFor('room-a')).not.toBe(keys.hostKeyFor('room-a'));
    });
  });

  describe('admit passes', () => {
    const now = Date.UTC(2026, 0, 1);

    it('accepts a fresh pass for its room only', () => {
      const pass = keys.issueAdmitPass('room-a', now);
      expect(keys.isAdmitPass('room-a', pass, now + 1000)).toBe(true);
      expect(keys.isAdmitPass('room-b', pass, now + 1000)).toBe(false);
    });

    it('expires', () => {
      const pass = keys.issueAdmitPass('room-a', now);
      expect(keys.isAdmitPass('room-a', pass, now + ADMIT_PASS_TTL_MS - 1)).toBe(true);
      expect(keys.isAdmitPass('room-a', pass, now + ADMIT_PASS_TTL_MS + 1)).toBe(false);
    });

    it('rejects a pass whose expiry was pushed out', () => {
      const pass = keys.issueAdmitPass('room-a', now);
      const [, sig] = pass.split('.');
      const later = (now + 10 * ADMIT_PASS_TTL_MS).toString(36);
      expect(keys.isAdmitPass('room-a', `${later}.${sig}`, now)).toBe(false);
    });

    it('rejects junk', () => {
      for (const junk of [undefined, '', '.', 'abc', '.sig', 'zz.', 42]) {
        expect(keys.isAdmitPass('room-a', junk, now)).toBe(false);
      }
    });

    it('is not interchangeable with a host key', () => {
      expect(keys.isAdmitPass('room-a', keys.hostKeyFor('room-a'), now)).toBe(false);
      expect(keys.isHostKey('room-a', keys.issueAdmitPass('room-a', now))).toBe(false);
    });
  });

  describe('secret checks at startup', () => {
    it('refuses to start without a usable secret', () => {
      expect(() => keysWith({})).toThrow(/JWT_SECRET/);
      expect(() => keysWith({ JWT_SECRET: 'change-me' })).toThrow(/JWT_SECRET/);
      expect(() => keysWith({ JWT_SECRET: 'short' })).toThrow(/JWT_SECRET/);
      expect(() => keysWith({ JWT_SECRET: SECRET, ROOM_KEY_SECRET: 'weak' })).toThrow(
        /ROOM_KEY_SECRET/,
      );
    });
  });
});
