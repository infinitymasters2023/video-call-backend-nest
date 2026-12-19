import {
  BadGatewayException,
  BadRequestException,
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
  PayloadTooLargeException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import Anthropic from '@anthropic-ai/sdk';

/** One spoken line, as the host's browser collected it during the call. */
export type TranscriptLine = { speaker: string; text: string; at?: number };

export type MeetingSummary = {
  title: string;
  overview: string;
  keyPoints: string[];
  decisions: string[];
  actionItems: { task: string; owner: string; due: string }[];
  openQuestions: string[];
  sentiment: 'positive' | 'neutral' | 'mixed' | 'negative';
};

/**
 * Longest transcript accepted, in characters (~150k tokens). A transcript past
 * this is refused with a clear message instead of being cut, because a summary
 * of the first half of a meeting would read as a summary of all of it.
 */
export const MAX_TRANSCRIPT_CHARS = 600_000;
const MAX_LINES = 20_000;

const MODEL = 'claude-opus-5-5';

const SUMMARY_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: [
    'title',
    'overview',
    'keyPoints',
    'decisions',
    'actionItems',
    'openQuestions',
    'sentiment',
  ],
  properties: {
    title: {
      type: 'string',
      description: 'A short title for the meeting, under 80 characters.',
    },
    overview: {
      type: 'string',
      description:
        'Two to four sentences: what the meeting was about and how it ended.',
    },
    keyPoints: { type: 'array', items: { type: 'string' } },
    decisions: { type: 'array', items: { type: 'string' } },
    actionItems: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['task', 'owner', 'due'],
        properties: {
          task: { type: 'string' },
          owner: {
            type: 'string',
            description: 'Who agreed to do it, or "Unassigned".',
          },
          due: {
            type: 'string',
            description: 'The deadline as said in the meeting, or "Not set".',
          },
        },
      },
    },
    openQuestions: { type: 'array', items: { type: 'string' } },
    sentiment: {
      type: 'string',
      enum: ['positive', 'neutral', 'mixed', 'negative'],
    },
  },
} as const;

const SYSTEM_PROMPT = `You write the notes for a video meeting from its live transcript.

The transcript comes from automatic speech recognition, one line per utterance, labelled with the speaker's display name. Expect recognition errors, half sentences and filler; read through them for what was meant. Participants may mix English with Tamil, Telugu, Kannada or Malayalam; write the notes in English.

Write for someone who missed the meeting and needs to act on it:
- keyPoints: the substance that was discussed, most important first. Skip greetings, small talk and audio checks.
- decisions: only things the participants actually agreed or settled. Leave the list empty if nothing was decided.
- actionItems: concrete follow-ups someone took on. Use the speaker's display name as owner when it is clear who committed; otherwise "Unassigned". Keep any deadline in the words used ("by Friday"); otherwise "Not set".
- openQuestions: questions raised and left unanswered.
- sentiment: the overall tone of the conversation.

Do not invent names, numbers, dates or commitments that are not in the transcript. If the transcript is too short or too garbled to say much, keep the lists short and say so in the overview.`;

@Injectable()
export class AiSummaryService {
  private readonly logger = new Logger(AiSummaryService.name);
  private client: Anthropic | null = null;

  constructor(private readonly config: ConfigService) {}

  /** The API client, or a 503 that tells the operator which setting is missing. */
  private getClient(): Anthropic {
    if (this.client) return this.client;
    const apiKey = this.config.get<string>('ANTHROPIC_API_KEY')?.trim();
    if (!apiKey || /^your-/i.test(apiKey)) {
      throw new ServiceUnavailableException(
        'AI summaries are not set up on this server yet (ANTHROPIC_API_KEY is missing).',
      );
    }
    // Two retries with backoff for rate limits and transient 5xx; the SDK
    // already honours retry-after.
    this.client = new Anthropic({
      apiKey,
      maxRetries: 2,
      timeout: 5 * 60 * 1000,
    });
    return this.client;
  }

  /** Turn the browser's lines into the text the model reads. Never truncates. */
  formatTranscript(lines: TranscriptLine[]): string {
    if (!Array.isArray(lines) || !lines.length) {
      throw new BadRequestException('There is no transcript to summarise yet.');
    }
    if (lines.length > MAX_LINES) {
      throw new PayloadTooLargeException(
        `This meeting's transcript has ${lines.length} lines, more than the ${MAX_LINES} one summary can cover.`,
      );
    }

    const startAt = lines.find((l) => Number.isFinite(l?.at))?.at;
    const out: string[] = [];
    for (const line of lines) {
      const text =
        typeof line?.text === 'string'
          ? line.text.replace(/\s+/g, ' ').trim()
          : '';
      if (!text) continue;
      const speaker =
        (typeof line?.speaker === 'string' ? line.speaker : '')
          .replace(/\s+/g, ' ')
          .trim()
          .slice(0, 80) || 'Unknown';
      const stamp =
        startAt !== undefined && Number.isFinite(line.at)
          ? `[${clock(Number(line.at) - Number(startAt))}] `
          : '';
      out.push(`${stamp}${speaker}: ${text}`);
    }
    if (!out.length) {
      throw new BadRequestException('There is no transcript to summarise yet.');
    }

    const transcript = out.join('\n');
    if (transcript.length > MAX_TRANSCRIPT_CHARS) {
      throw new PayloadTooLargeException(
        `This meeting's transcript is ${transcript.length.toLocaleString('en')} characters, ` +
          `more than the ${MAX_TRANSCRIPT_CHARS.toLocaleString('en')} one summary can cover.`,
      );
    }
    return transcript;
  }

  async summarise(
    lines: TranscriptLine[],
    context: { durationSec?: number; participants?: string[] },
  ) {
    const transcript = this.formatTranscript(lines);
    const client = this.getClient();

    const facts: string[] = [];
    if (context.durationSec && context.durationSec > 0) {
      facts.push(
        `Meeting length: about ${Math.max(1, Math.round(context.durationSec / 60))} minutes.`,
      );
    }
    const people = (context.participants || [])
      .filter((p) => typeof p === 'string' && p.trim())
      .slice(0, 100);
    if (people.length)
      facts.push(
        `Participants: ${people.map((p) => p.trim().slice(0, 80)).join(', ')}.`,
      );

    const userText =
      (facts.length ? facts.join('\n') + '\n\n' : '') +
      `<transcript>\n${transcript}\n</transcript>\n\nWrite the meeting notes.`;

    let response: Anthropic.Beta.Messages.BetaMessage;
    try {
      response = await client.beta.messages.create({
        model: MODEL,
        max_tokens: 16000,
        // A declined request is re-run on Anthropic's recommended fallback
        // model inside the same call instead of coming back empty.
        betas: ['server-side-fallback-2026-07-01'],
        fallbacks: 'default',
        output_config: {
          effort: 'medium',
          format: {
            type: 'json_schema',
            schema: SUMMARY_SCHEMA as unknown as Record<string, unknown>,
          },
        },
        system: SYSTEM_PROMPT,
        messages: [{ role: 'user', content: userText }],
      });
    } catch (err) {
      throw this.toHttpError(err);
    }

    if (response.stop_reason === 'refusal') {
      throw new HttpException(
        'The AI declined to summarise this meeting. You can still copy the transcript.',
        HttpStatus.UNPROCESSABLE_ENTITY,
      );
    }
    if (response.stop_reason === 'max_tokens') {
      this.logger.warn('Meeting summary hit max_tokens');
      throw new BadGatewayException(
        'The summary came back incomplete. Please try again.',
      );
    }

    const text = response.content
      .filter(
        (b): b is Anthropic.Beta.Messages.BetaTextBlock => b.type === 'text',
      )
      .map((b) => b.text)
      .join('');

    let summary: MeetingSummary;
    try {
      summary = JSON.parse(text) as MeetingSummary;
    } catch {
      this.logger.error('Meeting summary was not valid JSON');
      throw new BadGatewayException(
        'The summary came back in an unexpected shape. Please try again.',
      );
    }

    return {
      summary,
      model: response.model,
      generatedAt: new Date().toISOString(),
    };
  }

  /** Map SDK errors to responses the meeting page can show as they are. */
  private toHttpError(err: unknown): HttpException {
    if (err instanceof HttpException) return err;
    if (
      err instanceof Anthropic.AuthenticationError ||
      err instanceof Anthropic.PermissionDeniedError
    ) {
      this.logger.error(`Anthropic rejected the API key (${err.status})`);
      return new ServiceUnavailableException(
        'AI summaries are not available: the server API key was rejected.',
      );
    }
    if (err instanceof Anthropic.RateLimitError) {
      return new HttpException(
        'The AI service is busy. Please try again in a minute.',
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
    if (err instanceof Anthropic.APIConnectionError) {
      this.logger.error(`Could not reach the Anthropic API: ${err.message}`);
      return new ServiceUnavailableException(
        'Could not reach the AI service. Please try again.',
      );
    }
    if (err instanceof Anthropic.APIError) {
      this.logger.error(`Anthropic API error ${err.status}: ${err.message}`);
      return new BadGatewayException(
        'The AI service returned an error. Please try again.',
      );
    }
    this.logger.error(
      `Meeting summary failed: ${err instanceof Error ? err.message : String(err)}`,
    );
    return new BadGatewayException(
      'Could not create the summary. Please try again.',
    );
  }
}

function clock(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const mm = String(m).padStart(2, '0');
  const ss = String(s).padStart(2, '0');
  return h ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}
