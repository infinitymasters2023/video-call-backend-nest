import { Injectable, Logger } from '@nestjs/common';
import { AuthService } from 'src/auth/auth.service';
import { MeetingsRepository } from './meetings.repository';

/**
 * `badroom`: not a meeting ID. `signin`: no valid account. `unavailable`: it
 * could not be checked just now.
 */
export type GuestAccess = 'ok' | 'badroom' | 'signin' | 'unavailable';

/** /meeting/create makes every room id with randomUUID. */
const ROOM_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Who may ask to join a meeting.
 *
 * A participant needs a signed-in, active account. The one exception is a
 * meeting raised from a service ticket: its customer is texted the link and has
 * no account. That is decided by how the server recorded the room, never by the
 * parameters of the link, which anyone can type.
 */
@Injectable()
export class MeetingAccessService {
  private readonly logger = new Logger(MeetingAccessService.name);
  /** Ticket rooms made since the last restart; older ones are in the database. */
  private readonly ticketRooms = new Set<string>();

  constructor(
    private readonly auth: AuthService,
    private readonly meetings: MeetingsRepository,
  ) {}

  rememberTicketRoom(roomId: string) {
    this.ticketRooms.add(roomId);
  }

  isTicketRoom(roomId: string | undefined): boolean {
    return !!roomId && this.ticketRooms.has(roomId);
  }

  onSessionReplaced(tell: (userId: number, sid: string) => void) {
    this.auth.onSessionReplaced(tell);
  }

  /** Was `token` made by an earlier sign-in of this account than `sid`? */
  isReplaced(token: unknown, userId: number, sid: string): boolean {
    const session = this.auth.sessionOfToken(token);
    return !!session && session.userId === userId && session.sid !== sid;
  }

  async guestAccess(roomId: string, token: unknown): Promise<GuestAccess> {
    if (!ROOM_ID.test(roomId)) return 'badroom';
    if (this.ticketRooms.has(roomId)) return 'ok';

    let unavailable = false;
    if (typeof token === 'string' && token && token.length <= 4096) {
      try {
        if (await this.auth.resolveToken(token)) return 'ok';
      } catch (err) {
        // The database is down: not a reason to let anyone in unchecked.
        this.logger.error('Could not check a participant sign-in', err);
        unavailable = true;
      }
    }

    const row = await this.meetings.findByRoomId(roomId);
    if ((row?.MeetingType ?? '').toLowerCase() === 'agent') {
      this.ticketRooms.add(roomId);
      return 'ok';
    }
    return unavailable ? 'unavailable' : 'signin';
  }
}
