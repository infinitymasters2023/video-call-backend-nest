import { Module } from '@nestjs/common';
import { MeetingModule } from 'src/meeting/meeting.module';
import { AiSummaryController } from './ai-summary.controller';
import { AiSummaryService } from './ai-summary.service';

/** AI meeting notes: POST /api/meeting-summary (host only). */
@Module({
  imports: [MeetingModule],
  controllers: [AiSummaryController],
  providers: [AiSummaryService],
})
export class AiSummaryModule {}
