import { ConfigService } from '@nestjs/config';
import { HttpException } from '@nestjs/common';
import { RoomKeysService } from 'src/meeting/room-keys.service';
import { AiSummaryController } from './ai-summary.controller';
import { AiSummaryService, MAX_TRANSCRIPT_CHARS } from './ai-summary.service';

const SECRET = 'unit-test-secret-0123456789abcdef';

function statusOf(fn: () => unknown): number | undefined {
  try {
    fn();
  } catch (err) {
    return (err as HttpException).getStatus?.();
  }
  return undefined;
}

async function statusOfAsync(p: Promise<unknown>): Promise<number | undefined> {
  try {
    await p;
  } catch (err) {
    return (err as HttpException).getStatus?.();
  }
  return undefined;
}

describe('AiSummaryService.formatTranscript', () => {
  const service = new AiSummaryService(new ConfigService({}));

  it('labels each line with its speaker and time from the start', () => {
    const start = 1_700_000_000_000;
    const text = service.formatTranscript([
      { speaker: 'Asha', text: 'Shall we start?', at: start },
      { speaker: ' Ravi ', text: '  Yes,\n ready. ', at: start + 65_000 },
    ]);
    expect(text).toBe('[00:00] Asha: Shall we start?\n[01:05] Ravi: Yes, ready.');
  });

  it('refuses an empty transcript', () => {
    expect(statusOf(() => service.formatTranscript([]))).toBe(400);
    expect(statusOf(() => service.formatTranscript([{ speaker: 'A', text: '   ' }]))).toBe(400);
  });

  it('refuses, rather than cuts, a transcript that is too long', () => {
    const line = { speaker: 'A', text: 'x'.repeat(10_000) };
    const lines = Array.from({ length: Math.ceil(MAX_TRANSCRIPT_CHARS / 10_000) + 1 }, () => line);
    expect(statusOf(() => service.formatTranscript(lines))).toBe(413);
  });

  it('says the feature is not set up when the API key is missing', async () => {
    const lines = [{ speaker: 'A', text: 'hello' }];
    expect(await statusOfAsync(service.summarise(lines, {}))).toBe(503);
    const placeholder = new AiSummaryService(new ConfigService({ ANTHROPIC_API_KEY: 'your-anthropic-api-key' }));
    expect(await statusOfAsync(placeholder.summarise(lines, {}))).toBe(503);
  });
});

describe('AiSummaryController', () => {
  const keys = new RoomKeysService(new ConfigService({ JWT_SECRET: SECRET }));
  const fakeResult = { summary: { title: 't' }, model: 'm', generatedAt: 'now' };

  function controllerWith(summarise = jest.fn().mockResolvedValue(fakeResult)) {
    const service = { summarise } as unknown as AiSummaryService;
    return { controller: new AiSummaryController(service, keys), summarise };
  }

  const body = (roomId: string, hostKey: unknown) => ({
    roomId,
    hostKey,
    transcript: [{ speaker: 'A', text: 'hi', at: 1 }],
  });

  it('only lets the host of that room ask', async () => {
    const { controller, summarise } = controllerWith();
    expect(await statusOfAsync(controller.meetingSummary(body('room-a', 'nope')))).toBe(403);
    expect(await statusOfAsync(controller.meetingSummary(body('room-a', keys.hostKeyFor('room-b'))))).toBe(403);
    expect(summarise).not.toHaveBeenCalled();
    await expect(controller.meetingSummary(body('room-a', keys.hostKeyFor('room-a')))).resolves.toBe(fakeResult);
  });

  it('caps how many summaries one room can ask for', async () => {
    const { controller } = controllerWith();
    const ok = body('room-c', keys.hostKeyFor('room-c'));
    for (let i = 0; i < 6; i++) await controller.meetingSummary(ok);
    expect(await statusOfAsync(controller.meetingSummary(ok))).toBe(429);
  });

  it('runs one summary per room at a time', async () => {
    let release: (v: unknown) => void = () => undefined;
    const slow = jest.fn().mockReturnValue(new Promise((r) => { release = r; }));
    const { controller } = controllerWith(slow);
    const ok = body('room-d', keys.hostKeyFor('room-d'));
    const first = controller.meetingSummary(ok);
    expect(await statusOfAsync(controller.meetingSummary(ok))).toBe(429);
    release(fakeResult);
    await expect(first).resolves.toBe(fakeResult);
  });
});
