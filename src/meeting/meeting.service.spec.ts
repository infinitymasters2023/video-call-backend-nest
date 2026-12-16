import { Test, TestingModule } from '@nestjs/testing';
import { MeetingService } from './meeting.service';
import { MeetingsRepository } from './meetings.repository';
import { AuthService } from '../auth/auth.service';

describe('MeetingService', () => {
  let service: MeetingService;

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        MeetingService,
        { provide: MeetingsRepository, useValue: {} },
        { provide: AuthService, useValue: {} },
      ],
    }).compile();

    service = module.get<MeetingService>(MeetingService);
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });
});
