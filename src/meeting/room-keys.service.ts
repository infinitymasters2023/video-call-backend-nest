import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHmac, timingSafeEqual } from 'crypto';
import { roomKeySecret } from 'src/config/secrets';

/** How long a waiting-room pass stays valid after the host admits someone. */
export const ADMIT_PASS_TTL_MS = 12 * 60 * 60 * 1000;

/**
 * Proof of who may do what in a meeting, checked by the signalling server.
 *
 * Until now the server took the browser's word for `isAdmin`, so anyone with a
 * room id could join as host, skip the waiting room and kick or end the call.
 *
 * - A **host key** is handed to whoever creates the room (and travels in the
 *   organiser's host link). Only a client presenting it is treated as host.
 * - An **admit pass** is issued when a host admits a guest. The guest presents
 *   it on `join-room`, and again after a reconnect, which gives them a new
 *   socket id.
 *
 * Both are HMACs, so nothing is stored: they survive a server restart and work
 * on any instance sharing the secret.
 */
@Injectable()
export class RoomKeysService {
  private readonly secret: string;

  constructor(config: ConfigService) {
    this.secret = roomKeySecret(config);
  }

  /** The host key for a room. */
  hostKeyFor(roomId: string): string {
    return this.sign(`host:${roomId}`);
  }

  isHostKey(roomId: string, key: unknown): boolean {
    if (!roomId || typeof key !== 'string' || !key) return false;
    return this.same(key, this.hostKeyFor(roomId));
  }

  /** A pass letting an admitted guest (re)join this room until it expires. */
  issueAdmitPass(roomId: string, now = Date.now()): string {
    const expires = (now + ADMIT_PASS_TTL_MS).toString(36);
    return `${expires}.${this.sign(`admit:${roomId}:${expires}`)}`;
  }

  isAdmitPass(roomId: string, pass: unknown, now = Date.now()): boolean {
    if (!roomId || typeof pass !== 'string') return false;
    const dot = pass.indexOf('.');
    if (dot <= 0) return false;
    const expires = pass.slice(0, dot);
    const expiresAt = parseInt(expires, 36);
    if (!Number.isFinite(expiresAt) || expiresAt < now) return false;
    return this.same(pass.slice(dot + 1), this.sign(`admit:${roomId}:${expires}`));
  }

  private sign(message: string): string {
    return createHmac('sha256', this.secret).update(message).digest('base64url');
  }

  private same(a: string, b: string): boolean {
    const left = Buffer.from(a);
    const right = Buffer.from(b);
    return left.length === right.length && timingSafeEqual(left, right);
  }
}
