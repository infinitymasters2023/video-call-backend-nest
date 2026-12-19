import { Module } from '@nestjs/common';
import { AppController } from './app.controller';
import { AppService } from './app.service';
import { SignalingGateway } from './signaling/signaling.gateway';
import { RoomController } from './room/room.controller';
import { MeetingModule } from './meeting/meeting.module';
import { ConfigModule } from '@nestjs/config';
import { DatabaseModule } from './database/database.module';
import { MediaModule } from './media/media.module';
import { PersonInfoModule } from './person-info/personinfo.module';
import { LiveTranslateModule } from './live-translate/live-translate.module';
import { LiveTranscribeModule } from './live-transcribe/live-transcribe.module';
import { AuthModule } from './auth/auth.module';
import { AgentAuthModule } from './agent-auth/agent-auth.module';
import { AiSummaryModule } from './ai-summary/ai-summary.module';
@Module({
  imports: [
    // .env.production wins where both exist (that is the file the deploy notes
    // tell the server to use); a dev machine with only .env is unaffected.
    // Real environment variables override both.
    ConfigModule.forRoot({ isGlobal: true, envFilePath: ['.env.production', '.env'] }),
    DatabaseModule,
    AgentAuthModule,
    AuthModule,
    LiveTranslateModule,
    LiveTranscribeModule,
    MediaModule,
    PersonInfoModule,
    MeetingModule,
    AiSummaryModule],
  controllers: [AppController, RoomController],
  providers: [AppService, SignalingGateway],
})
export class AppModule { }
