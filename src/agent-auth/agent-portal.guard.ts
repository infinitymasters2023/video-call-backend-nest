import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
} from '@nestjs/common';
import { AgentAccess, AgentAuthService } from './agent-auth.service';

/** The request, once AgentPortalGuard has said who is calling. */
export type AgentRequest = { agentAccess?: AgentAccess };

/**
 * Lets a request through to an agent-portal endpoint only with the shared key
 * (portal server) or an agent token (agent's browser), and records which on
 * the request so the handler can check the ticket it touches.
 *
 * Refuses with 403, not 401: the InfyMeet app signs a user out on any 401,
 * which would throw a customer opening an invite link out of the page.
 */
@Injectable()
export class AgentPortalGuard implements CanActivate {
  constructor(private readonly agentAuth: AgentAuthService) {}

  canActivate(context: ExecutionContext): boolean {
    const req = context.switchToHttp().getRequest<AgentRequest & { headers: any }>();
    const access = this.agentAuth.access(req.headers ?? {});
    if (!access) {
      throw new ForbiddenException('Open this from the agent portal to use it.');
    }
    req.agentAccess = access;
    return true;
  }
}
