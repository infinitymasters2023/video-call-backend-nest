import { ConfigService } from '@nestjs/config';
import { Test, TestingModule } from '@nestjs/testing';
import { AuthService } from 'src/auth/auth.service';
import { MeetingService } from './meeting.service';
import { MeetingsRepository } from './meetings.repository';
import { RoomKeysService } from './room-keys.service';

describe('MeetingService', () => {
  let service: MeetingService;
  let keys: RoomKeysService;
  const repo = { recordMeeting: jest.fn().mockResolvedValue(undefined) };
  const auth = { resolveToken: jest.fn().mockResolvedValue(null), publicUser: jest.fn() };

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        MeetingService,
        RoomKeysService,
        { provide: MeetingsRepository, useValue: repo },
        { provide: AuthService, useValue: auth },
        {
          provide: ConfigService,
          useValue: {
            get: (key: string) =>
              key === 'ROOM_KEY_SECRET'
                ? 'test-room-key-secret-that-is-long-enough'
                : undefined,
          },
        },
      ],
    }).compile();

    service = module.get<MeetingService>(MeetingService);
    keys = module.get<RoomKeysService>(RoomKeysService);
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  it('gives the creator a working host key, and nobody else', async () => {
    const created = await service.createMeeting({ title: 'Standup', hostName: 'Ana' });

    expect(keys.isHostKey(created.roomId, created.hostKey)).toBe(true);
    // GET /meeting/:roomId returns this to anyone with the id.
    expect(service.getMeeting(created.roomId)).not.toHaveProperty('hostKey');
  });
});
