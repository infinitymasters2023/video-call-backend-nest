import { ConfigService } from '@nestjs/config';

/**
 * Credentials and signing keys come from the environment only.
 *
 * They used to sit in the source as fallbacks, which put them in git and meant
 * a server missing its env file quietly ran on shared, public values. Now a
 * missing required value stops the app at startup with a message naming it.
 */

const PLACEHOLDER = /^(change-?me|secret|password|replace-with.*|your-.*)$/i;

/** Shortest JWT signing secret accepted. */
export const MIN_JWT_SECRET_LENGTH = 16;

/** A setting the app cannot run without. */
export function requireSetting(config: ConfigService, key: string): string {
  const value = config.get<string>(key)?.trim();
  if (!value) {
    throw new Error(
      `Missing required setting ${key}. Add it to .env or .env.production ` +
        `(see .env.production.example).`,
    );
  }
  return value;
}

/**
 * The key that signs login tokens (and, through roomKeySecret, host keys).
 *
 * Refuses blanks, the old 'change-me' fallback and template placeholders,
 * because anyone who knows the key can mint a token for any user.
 */
export function jwtSecret(config: ConfigService): string {
  const value = (
    config.get<string>('JWT_SECRET') ||
    config.get<string>('ACCESS_TOKEN_SECRET_KEY') ||
    ''
  ).trim();

  if (!value || PLACEHOLDER.test(value) || value.length < MIN_JWT_SECRET_LENGTH) {
    throw new Error(
      `JWT_SECRET must be set to a random value of at least ${MIN_JWT_SECRET_LENGTH} ` +
        `characters (not a placeholder). Generate one with: ` +
        `node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"`,
    );
  }
  return value;
}

/**
 * Secret behind meeting host keys and waiting-room passes.
 *
 * ROOM_KEY_SECRET if set, otherwise the JWT secret. The HMAC inputs carry
 * their own prefixes, so sharing the JWT secret cannot produce a value that
 * passes as a login token or vice versa.
 */
export function roomKeySecret(config: ConfigService): string {
  const own = config.get<string>('ROOM_KEY_SECRET')?.trim();
  if (own) {
    if (PLACEHOLDER.test(own) || own.length < MIN_JWT_SECRET_LENGTH) {
      throw new Error(
        `ROOM_KEY_SECRET is set but too weak; use at least ${MIN_JWT_SECRET_LENGTH} random characters.`,
      );
    }
    return own;
  }
  return jwtSecret(config);
}

/** Shortest agent-portal key accepted. */
export const MIN_AGENT_PORTAL_KEY_LENGTH = 32;

/**
 * The key shared with the agent portal, or '' when it is not configured.
 *
 * Optional, so this API can go live before the portal signs its links (the
 * agent endpoints stay open until then, with a warning at startup). Once set it
 * must be strong: it is what stands between the internet and customer records.
 */
export function agentPortalKey(config: ConfigService): string {
  const value = config.get<string>('AGENT_PORTAL_API_KEY')?.trim() ?? '';
  if (value && (PLACEHOLDER.test(value) || value.length < MIN_AGENT_PORTAL_KEY_LENGTH)) {
    throw new Error(
      `AGENT_PORTAL_API_KEY is set but too weak; use at least ` +
        `${MIN_AGENT_PORTAL_KEY_LENGTH} random characters.`,
    );
  }
  return value;
}

/** An optional credential: returns '' and logs once when it is missing. */
export function optionalSetting(
  config: ConfigService,
  key: string,
  purpose: string,
): string {
  const value = config.get<string>(key)?.trim() ?? '';
  if (!value) {
    console.warn(`⚠  ${key} is not set — ${purpose} will fail until it is.`);
  }
  return value;
}
