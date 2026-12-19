import {
  Body,
  Controller,
  ForbiddenException,
  HttpCode,
  HttpException,
  HttpStatus,
  Post,
} from '@nestjs/common';
import { RoomKeysService } from 'src/meeting/room-keys.service';
import { AiSummaryService, TranscriptLine } from './ai-summary.service';

type SummaryRequest = {
  roomId?: unknown;
  hostKey?: unknown;
  transcript?: unknown;
  durationSec?: unknown;
  participants?: unknown;
};

/** At most this many summaries per room in RATE_WINDOW_MS, and one at a time. */
const RATE_LIMIT = 6;
const RATE_WINDOW_MS = 60 * 60 * 1000;

@Controller('api')
export class AiSummaryController {
  /** roomId → times of recent requests. In memory: a restart simply resets it. */
  private readonly recent = new Map<string, number[]>();
  private readonly running = new Set<string>();

  constructor(
    private readonly service: AiSummaryService,
    private readonly keys: RoomKeysService,
  ) {}

  /**
   * Summarise a meeting from the transcript the host's browser collected.
   *
   * Only the host may ask (the same host key the signalling server checks),
   * so a link to the room is not enough to spend the AI budget.
   */
  @Post('meeting-summary')
  @HttpCode(200)
  async meetingSummary(@Body() body: SummaryRequest) {
    const roomId = typeof body?.roomId === 'string' ? body.roomId.trim() : '';
    if (!roomId || !this.keys.isHostKey(roomId, body?.hostKey)) {
      throw new ForbiddenException(
        'Only the meeting host can create the AI summary.',
      );
    }

    this.takeSlot(roomId);
    try {
      return await this.service.summarise(body.transcript as TranscriptLine[], {
        durationSec:
          typeof body.durationSec === 'number' ? body.durationSec : undefined,
        participants: Array.isArray(body.participants)
          ? (body.participants as string[])
          : undefined,
      });
    } finally {
      this.running.delete(roomId);
    }
  }

  private takeSlot(roomId: string) {
    if (this.running.has(roomId)) {
      throw new HttpException(
        'A summary for this meeting is already being written.',
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
    const now = Date.now();
    const times = (this.recent.get(roomId) || []).filter(
      (t) => now - t < RATE_WINDOW_MS,
    );
    if (times.length >= RATE_LIMIT) {
      throw new HttpException(
        'This meeting has had several summaries already. Please try again later.',
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
    times.push(now);
    this.recent.set(roomId, times);
    this.running.add(roomId);

    // Keep the map from growing without bound on a long-running server.
    if (this.recent.size > 5000) {
      for (const [id, list] of this.recent) {
        if (!list.some((t) => now - t < RATE_WINDOW_MS)) this.recent.delete(id);
      }
    }
  }
}
