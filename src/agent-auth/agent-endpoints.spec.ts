import { INestApplication } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { createHmac } from 'crypto';
import request from 'supertest';
import { AuthService } from 'src/auth/auth.service';
import { HelperService } from 'src/helper/helper.service';
import { WhatsappService } from 'src/helper/whatsapp.service';
import { MediaController } from 'src/media/media.controller';
import { MediaService } from 'src/media/media.service';
import { MeetingsRepository } from 'src/meeting/meetings.repository';
import { ScheduledJobsRepository } from 'src/meeting/scheduled-jobs.repository';
import { RoomKeysService } from 'src/meeting/room-keys.service';
import { MeetingSchedulerService } from 'src/person-info/meeting-scheduler.service';
import { PersonInfoController } from 'src/person-info/personinfo.controller';
import { PersonInfoService } from 'src/person-info/personinfo.service';
import { AgentAuthService } from './agent-auth.service';
import { AgentPortalGuard } from './agent-portal.guard';

const PORTAL_KEY = 'portal-shared-key-0123456789abcdefghijkl';

function signedLink(qu: string, userid: string) {
  const exp = String(Math.floor(Date.now() / 1000) + 600);
  const sig = createHmac('sha256', PORTAL_KEY).update(`${qu}|${userid}|${exp}`).digest('hex');
  return { exp, sig };
}

/**
 * The agent endpoints through real Nest routing, so the guard wiring is
 * tested too, not just the service behind it. Data access is mocked.
 */
async function startApp(settings: Record<string, string>) {
  const personInfo = {
    serviceCallInfo: jest.fn().mockResolvedValue({
      status: true,
      data: { TicketNO: 'TKT-1', UserName: 'agent one' },
      message: 'ok',
    }),
    getCustomerInfoByTicketNo: jest.fn().mockResolvedValue({ status: true, data: { customername: 'C' } }),
    getAssignedTechniciansByTicketNo: jest.fn().mockResolvedValue({ status: true, data: [] }),
    createVideoCall: jest.fn().mockResolvedValue({ status: true }),
    getUserByEmailOrMobile: jest.fn().mockResolvedValue({ status: true, data: [] }),
  };
  const media = {
    uploadDocument: jest.fn().mockResolvedValue({ status: true }),
    getDocmaster: jest.fn().mockResolvedValue({ status: true, data: [] }),
  };

  const moduleRef = await Test.createTestingModule({
    controllers: [PersonInfoController, MediaController],
    providers: [
      AgentAuthService,
      AgentPortalGuard,
      {
        provide: ConfigService,
        useValue: new ConfigService({ JWT_SECRET: 'unit-test-secret-0123456789abcdef', ...settings }),
      },
      { provide: PersonInfoService, useValue: personInfo },
      { provide: MediaService, useValue: media },
      { provide: HelperService, useValue: {} },
      { provide: WhatsappService, useValue: {} },
      { provide: MeetingSchedulerService, useValue: { restorePending: jest.fn() } },
      { provide: AuthService, useValue: { verifyToken: jest.fn() } },
      { provide: MeetingsRepository, useValue: {} },
      { provide: ScheduledJobsRepository, useValue: {} },
      { provide: RoomKeysService, useValue: {} },
    ],
  }).compile();

  const app = moduleRef.createNestApplication({ logger: false });
  await app.init();
  return { app, personInfo, media };
}

describe('agent-portal endpoints', () => {
  let app: INestApplication;
  let personInfo: Awaited<ReturnType<typeof startApp>>['personInfo'];
  let media: Awaited<ReturnType<typeof startApp>>['media'];

  beforeEach(() => jest.spyOn(console, 'warn').mockImplementation(() => undefined));
  afterEach(async () => {
    await app?.close();
    jest.restoreAllMocks();
  });

  describe('with AGENT_PORTAL_API_KEY set', () => {
    beforeEach(async () => {
      ({ app, personInfo, media } = await startApp({ AGENT_PORTAL_API_KEY: PORTAL_KEY }));
    });

    /** What the app does after an agent opens a signed portal link. */
    async function agentToken(): Promise<string> {
      const res = await request(app.getHttpServer())
        .post('/person-info/service_call_info')
        .send({ quNumber: 'Q1', userid: 'U1', ...signedLink('Q1', 'U1') })
        .expect(201);
      expect(typeof res.body.agentToken).toBe('string');
      return res.body.agentToken;
    }

    it('refuses an unsigned service-call lookup with 403 (not 401)', async () => {
      await request(app.getHttpServer())
        .post('/person-info/service_call_info')
        .send({ quNumber: 'Q1', userid: 'U1' })
        .expect(403);
      expect(personInfo.serviceCallInfo).not.toHaveBeenCalled();
    });

    it('swaps a signed link for data and an agent token', async () => {
      const token = await agentToken();
      expect(personInfo.serviceCallInfo).toHaveBeenCalledWith({ quNumber: 'Q1', userid: 'U1' });
      expect(token.split('.')).toHaveLength(2);
    });

    it('lets the agent reload with the token instead of the link', async () => {
      const token = await agentToken();
      await request(app.getHttpServer())
        .post('/person-info/service_call_info')
        .set('X-Agent-Token', token)
        .send({ quNumber: 'Q1', userid: 'U1' })
        .expect(201);
    });

    it.each([
      ['get', '/person-info/customer-info?ticketNo=TKT-1'],
      ['get', '/person-info/assigned-technicians?ticketNo=TKT-1'],
      ['get', '/media/doc'],
    ])('refuses %s %s without credentials', async (method, url) => {
      await (request(app.getHttpServer()) as any)[method](url).expect(403);
    });

    it("gives an agent their own ticket's records, and no other ticket's", async () => {
      const token = await agentToken();
      const server = request(app.getHttpServer());

      await server.get('/person-info/customer-info?ticketNo=TKT-1').set('X-Agent-Token', token).expect(200);
      await server.get('/person-info/customer-info?ticketNo=TKT-2').set('X-Agent-Token', token).expect(403);
      await server
        .get('/person-info/assigned-technicians?ticketNo=TKT-2')
        .set('X-Agent-Token', token)
        .expect(403);
      expect(personInfo.getCustomerInfoByTicketNo).toHaveBeenCalledTimes(1);
      expect(personInfo.getAssignedTechniciansByTicketNo).not.toHaveBeenCalled();
    });

    it("uploads only to the agent's own ticket", async () => {
      const token = await agentToken();
      const doc = { DocumentName: '114', DocumentPath: 'data:image/png;base64,AA==' };
      const server = request(app.getHttpServer());

      await server.post('/media/upload').set('X-Agent-Token', token).send({ ...doc, TicketNo: 'TKT-2' }).expect(403);
      await server.post('/media/upload').set('X-Agent-Token', token).send({ ...doc, TicketNo: 'TKT-1' }).expect(201);
      expect(media.uploadDocument).toHaveBeenCalledTimes(1);
    });

    it('refuses video-call requests and invites on another ticket or call', async () => {
      const token = await agentToken();
      const server = request(app.getHttpServer());

      await server
        .post('/person-info/video-call-request')
        .set('X-Agent-Token', token)
        .send({ ticketNo: 'TKT-2', roomId: 'r' })
        .expect(403);
      await server
        .post('/person-info/send_meeting_link')
        .set('X-Agent-Token', token)
        .send({ quNumber: 'Q2', meetingLink: 'https://x' })
        .expect(403);
      expect(personInfo.createVideoCall).not.toHaveBeenCalled();
    });

    it('lets the portal server in with X-Api-Key, for any ticket', async () => {
      await request(app.getHttpServer())
        .get('/person-info/customer-info?ticketNo=TKT-9')
        .set('X-Api-Key', PORTAL_KEY)
        .expect(200);
    });

    it('looks up other users by email only for the portal server', async () => {
      const server = request(app.getHttpServer());
      await server.get('/person-info/user?email=someone@example.com').expect(403);

      await server.get('/person-info/user?email=someone@example.com').set('X-Api-Key', PORTAL_KEY).expect(200);
      expect(personInfo.getUserByEmailOrMobile).toHaveBeenCalledWith('someone@example.com', undefined);
    });
  });

  describe('without AGENT_PORTAL_API_KEY', () => {
    beforeEach(async () => {
      ({ app, personInfo, media } = await startApp({}));
    });

    it('behaves as before, so it can deploy ahead of the portal change', async () => {
      const server = request(app.getHttpServer());
      const res = await server
        .post('/person-info/service_call_info')
        .send({ quNumber: 'Q1', userid: 'U1' })
        .expect(201);
      expect(typeof res.body.agentToken).toBe('string');

      await server.get('/person-info/customer-info?ticketNo=TKT-9').expect(200);
      await server.get('/media/doc').expect(200);
    });
  });
});
