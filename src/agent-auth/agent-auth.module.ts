import { Global, Module } from '@nestjs/common';
import { AgentAuthService } from './agent-auth.service';
import { AgentPortalGuard } from './agent-portal.guard';

/** Global: the person-info and media endpoints and main.ts all check it. */
@Global()
@Module({
  providers: [AgentAuthService, AgentPortalGuard],
  exports: [AgentAuthService, AgentPortalGuard],
})
export class AgentAuthModule {}
