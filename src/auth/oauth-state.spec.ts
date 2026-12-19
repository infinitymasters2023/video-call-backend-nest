import { AuthService, isSafeNextPath } from './auth.service';

// Neither method touches `this`, so they can be exercised without building
// AuthService and its database dependencies.
const service = AuthService.prototype as unknown as {
  encodeOAuthState(next: string | undefined, redirectUri: string, nonce?: string): string;
  decodeOAuthState(state?: string): { next: string; redirectUri: string; nonce: string };
};

const NONCE = '0123456789abcdef0123456789abcdef';
const CALLBACK = 'https://api.example.test/auth/google/callback';

describe('isSafeNextPath', () => {
  it.each(['/', '/meeting/?roomId=abc', '/meetings/#today'])('allows %s', (path) => {
    expect(isSafeNextPath(path)).toBe(true);
  });

  it.each([
    'https://evil.example',
    '//evil.example',
    '/\\evil.example',
    '/\t/evil.example',
    '/\n/evil.example',
    'meeting',
    '',
  ])('refuses %j', (path) => {
    expect(isSafeNextPath(path)).toBe(false);
  });
});

describe('Google OAuth state', () => {
  it('round-trips the destination, callback and nonce', () => {
    const state = service.encodeOAuthState('/meeting/?roomId=abc', CALLBACK, NONCE);
    expect(service.decodeOAuthState(state)).toEqual({
      next: '/meeting/?roomId=abc',
      redirectUri: CALLBACK,
      nonce: NONCE,
    });
  });

  it('drops an off-site destination', () => {
    const state = service.encodeOAuthState('/\\evil.example', CALLBACK, NONCE);
    expect(service.decodeOAuthState(state).next).toBe('');
  });

  it('drops a malformed nonce', () => {
    const state = service.encodeOAuthState('/', CALLBACK, '<script>');
    expect(service.decodeOAuthState(state).nonce).toBe('');
  });

  it('re-checks a state that was built by hand', () => {
    const forged = Buffer.from(
      JSON.stringify({ n: '//evil.example', r: CALLBACK, c: 'short' }),
      'utf8',
    ).toString('base64url');
    expect(service.decodeOAuthState(forged)).toEqual({
      next: '',
      redirectUri: CALLBACK,
      nonce: '',
    });
  });

  it('survives garbage', () => {
    expect(service.decodeOAuthState('not base64 json')).toEqual({
      next: '',
      redirectUri: '',
      nonce: '',
    });
    expect(service.decodeOAuthState(undefined)).toEqual({
      next: '',
      redirectUri: '',
      nonce: '',
    });
  });
});
