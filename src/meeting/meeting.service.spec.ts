import { ConfigService } from '@nestjs/config';
import { Test, TestingModule } from '@nestjs/testing';
import { AuthService } from 'src/auth/auth.service';
import { MeetingService } from './meeting.service';
import { MeetingsRepository } from './meetings.repository';
import { RoomKeysService } from './room-keys.service';
import { MeetingAccessService } from './meeting-access.service';

describe('MeetingService', () => {
  let service: MeetingService;
  let keys: RoomKeysService;
  let access: MeetingAccessService;
  const repo = { recordMeeting: jest.fn().mockResolvedValue(undefined) };
  const auth = { resolveToken: jest.fn().mockResolvedValue(null), publicUser: jest.fn() };

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        MeetingService,
        RoomKeysService,
        MeetingAccessService,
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
    access = module.get<MeetingAccessService>(MeetingAccessService);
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

  it('opens only ticket meetings to people without an account', async () => {
    const ticket = await service.createMeeting({ isAgent: true });
    const plain = await service.createMeeting({});
    (repo as any).findByRoomId = jest.fn().mockResolvedValue(null);
    expect(await access.guestAccess(ticket.roomId, undefined)).toBe('ok');
    expect(await access.guestAccess(plain.roomId, undefined)).toBe('signin');
  });
});
