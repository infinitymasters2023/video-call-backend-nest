import { Module } from '@nestjs/common';
import { MeetingController } from './meeting.controller';
import { MeetingService } from './meeting.service';
import { MeetingsRepository } from './meetings.repository';
import { ScheduledJobsRepository } from './scheduled-jobs.repository';
import { RoomKeysService } from './room-keys.service';
import { MeetingAccessService } from './meeting-access.service';
import { DatabaseModule } from 'src/database/database.module';
import { AuthModule } from 'src/auth/auth.module';

@Module({
  imports: [DatabaseModule, AuthModule],
  controllers: [MeetingController],
  providers: [MeetingService, MeetingsRepository, ScheduledJobsRepository, RoomKeysService, MeetingAccessService],
  // person-info schedules and logs meetings too, so both repositories travel
  // with this module rather than being duplicated there. RoomKeysService is
  // also used by the signalling gateway (AppModule) to check host keys, and
  // MeetingAccessService to check who may ask to join.
  exports: [MeetingsRepository, ScheduledJobsRepository, RoomKeysService, MeetingAccessService],
})
export class MeetingModule {}
