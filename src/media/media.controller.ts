import { Body, Controller, Post, Get, Req, UseGuards } from '@nestjs/common';

import {
  ApiTags,
} from '@nestjs/swagger';
import { MediaService } from './media.service';
import { UploadDocumentDto } from './media.dtos';
import { AgentAuthService } from 'src/agent-auth/agent-auth.service';
import { AgentPortalGuard } from 'src/agent-auth/agent-portal.guard';
import type { AgentRequest } from 'src/agent-auth/agent-portal.guard';


/** Ticket documents: for the agent portal and agents working a ticket only. */
@ApiTags('Media')
@UseGuards(AgentPortalGuard)
@Controller('media')
export class MediaController {
  constructor(
    private readonly mediaService: MediaService,
    private readonly agentAuth: AgentAuthService,
  ) { }


  @Post('upload')
  async uploadDocument(@Body() dto: UploadDocumentDto, @Req() req: AgentRequest) {
    // Files land in the ticket's folder and record, so only the agent's own.
    this.agentAuth.assertTicket(req.agentAccess, dto?.TicketNo);
    return this.mediaService.uploadDocument(dto);
  }

  @Get('doc')
  async docmasterdata() {
    return this.mediaService.getDocmaster();
  }
}
