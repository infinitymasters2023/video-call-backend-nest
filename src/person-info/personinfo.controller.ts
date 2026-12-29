/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-return, @typescript-eslint/no-unsafe-argument */
import {
  Body,
  Controller,
  Post,
  Get,
  Param,
  Query,
  Headers,
  OnModuleInit,
  ForbiddenException,
  Req,
  UseGuards,
} from '@nestjs/common';
import { createHash, randomUUID } from 'crypto';

import { ApiTags } from '@nestjs/swagger';
import { PersonInfoService } from './personinfo.service';
import {
  GetServiceCallDTO,
  SendCustomInviteDTO,
  SendMeetingDTO,
  TestWhatsappDto,
} from './personinfo.dtos';
import { HelperService } from 'src/helper/helper.service';
import { WhatsappService } from 'src/helper/whatsapp.service';
import {
  MeetingSchedulerService,
  ScheduleMeta,
} from './meeting-scheduler.service';
import { MeetingsRepository } from 'src/meeting/meetings.repository';
import { ScheduledJobsRepository } from 'src/meeting/scheduled-jobs.repository';
import { RoomKeysService } from 'src/meeting/room-keys.service';
import { AuthService } from 'src/auth/auth.service';
import { AgentAuthService } from 'src/agent-auth/agent-auth.service';
import { AgentPortalGuard } from 'src/agent-auth/agent-portal.guard';
import type { AgentRequest } from 'src/agent-auth/agent-portal.guard';

@ApiTags('person-info')
@Controller('person-info')
export class PersonInfoController implements OnModuleInit {
  constructor(
    private readonly personInfoService: PersonInfoService,
    private readonly helperService: HelperService,
    private readonly whatsappService: WhatsappService,
    private readonly meetingSchedulerService: MeetingSchedulerService,
    private readonly authService: AuthService,
    private readonly meetingsRepo: MeetingsRepository,
    private readonly jobsRepo: ScheduledJobsRepository,
    private readonly agentAuth: AgentAuthService,
    private readonly roomKeys: RoomKeysService,
  ) {}

  private static readonly NOT_SIGNED_IN = {
    statusCode: 401,
    isSuccess: false,
    message: 'Please sign in again to manage your meetings.',
    data: null,
  };

  /**
   * Email of the account behind a bearer token, lower-cased, or null.
   *
   * Scheduled meetings belong to this email. It used to be taken from the
   * request (`hostEmail`), so anyone could list, move or cancel anyone's.
   */
  private async signedInEmail(authorization?: string): Promise<string | null> {
    const token = (authorization ?? '').replace(/^Bearer\s+/i, '').trim();
    if (!token) return null;
    try {
      const record = await this.authService.resolveToken(token);
      if (!record) return null;
      const email = (this.authService.publicUser(record).email ?? '')
        .trim()
        .toLowerCase();
      return email || null;
    } catch {
      return null;
    }
  }

  /** Does this scheduled job belong to `email`? */
  private ownsJob(
    job: { meta?: { hostEmail?: string } } | null | undefined,
    email: string,
  ): boolean {
    return !!job && (job.meta?.hostEmail ?? '').trim().toLowerCase() === email;
  }

  /**
   * Where an agent's session starts: a link the portal signed (or a token from
   * an earlier call to this) is exchanged for an agent token scoped to this
   * service call and its ticket. See AgentAuthService.
   */
  @Post('/service_call_info')
  async serviceCallInfo(
    @Body() dto: GetServiceCallDTO,
    @Headers() headers: Record<string, string | string[] | undefined>,
  ) {
    const qu = String(dto?.quNumber ?? '').trim();
    const userid = String(dto?.userid ?? '').trim();
    if (
      !this.agentAuth.mayOpenServiceCall(headers, {
        qu,
        userid,
        exp: dto?.exp,
        sig: dto?.sig,
      })
    ) {
      throw new ForbiddenException('Open this call from the agent portal.');
    }

    const result: any = await this.personInfoService.serviceCallInfo({
      quNumber: qu,
      userid,
    });
    if (!result?.status || !result?.data) return result;

    return {
      ...result,
      agentToken: this.agentAuth.issueToken({
        q: qu,
        u: userid,
        t: String(result.data.TicketNO ?? '').trim(),
      }),
    };
  }

  @UseGuards(AgentPortalGuard)
  @Post('/send_meeting_link')
  async sendMeetingLink(
    @Body() sendMeetingDto: SendMeetingDTO,
    @Req() req: AgentRequest,
  ) {
    // Invites go out in the service call's name, so only for the agent's own.
    this.agentAuth.assertServiceCall(req.agentAccess, sendMeetingDto?.quNumber);

    if (sendMeetingDto.scheduleAt) {
      const runAt = new Date(sendMeetingDto.scheduleAt);

      if (Number.isNaN(runAt.getTime())) {
        return {
          statusCode: 400,
          isSuccess: false,
          message: 'Invalid scheduleAt datetime',
          data: null,
        };
      }

      if (runAt.getTime() <= Date.now()) {
        return {
          statusCode: 400,
          isSuccess: false,
          message: 'scheduleAt must be a future datetime',
          data: null,
        };
      }

      const scheduled = this.meetingSchedulerService.scheduleMeeting(
        runAt,
        async () => this.dispatchMeetingLink(sendMeetingDto),
      );

      return {
        statusCode: 202,
        isSuccess: true,
        message: 'Meeting link send scheduled successfully',
        data: scheduled,
      };
    }

    return this.dispatchMeetingLink(sendMeetingDto);
  }

  @Get('/meeting_schedule/:scheduleId')
  getMeetingScheduleStatus(@Param('scheduleId') scheduleId: string) {
    const job = this.meetingSchedulerService.getJobStatus(scheduleId);

    if (!job) {
      return {
        statusCode: 404,
        isSuccess: false,
        message: 'Scheduled meeting not found',
        data: null,
      };
    }
    // getJobStatus never includes the host link (it carries the host key), so
    // this stays safe to answer for the agent portal, which has no session.

    return {
      statusCode: 200,
      isSuccess: true,
      message: 'Scheduled meeting fetched successfully',
      data: job,
    };
  }

  private async dispatchMeetingLink(sendMeetingDto: SendMeetingDTO) {
    const { meetingLink, quNumber, ...otherData } = sendMeetingDto;
    const link = (meetingLink ?? '').trim();
    if (!/^https?:\/\//i.test(link)) {
      return {
        statusCode: 400,
        isSuccess: false,
        message: 'The meeting link is missing. Please reopen the share window and try again.',
        data: null,
      };
    }

    // ── The claim behind an agent's call, when there is one ──
    // An ordinary meeting has no service call; its guests get a plain invite
    // instead of being refused with "Claim/User info not found".
    let claimInfo: any = null;
    if ((quNumber ?? '').trim()) {
      try {
        const commonInfo = await this.withTimeout(
          this.personInfoService.getMeetingClaimUserInfo(
            quNumber ?? '',
            sendMeetingDto.userEmail ?? '',
            sendMeetingDto.userMobile ?? '',
          ),
          15000,
          'claim lookup',
        );
        claimInfo = commonInfo?.data ?? null;
      } catch (err) {
        console.warn(`Claim lookup for ${quNumber} failed: ${err}`);
      }
    }

    // ── Who to send to ──
    const sendTo = Object.values(otherData)
      .flat()
      .filter((value) => typeof value === 'string' && value.trim() !== '') as string[];
    const { emails, mobiles } = await this.helperService.textEmailOrMobiles(sendTo);
    if (emails.length === 0 && mobiles.length === 0) {
      return {
        statusCode: 400,
        isSuccess: false,
        message: 'Please enter a valid email address or 10-digit mobile number.',
        data: null,
      };
    }

    // The agent's own copy opens the call in agent mode.
    const agentLink = claimInfo
      ? this.withParams(link, { qu: quNumber ?? '', userid: claimInfo.userid ?? '', mode: 'AGENT' })
      : link;
    const sender = (sendMeetingDto.participantName ?? '').trim() || 'Infinity Customer Care';

    // Each message is tried on its own and time-limited, so one slow or failing
    // channel (a blocked mail server, a slow SMS gateway) can neither hold the
    // whole request open nor sink the messages that did go out.
    const results: { type: string; channel: 'email' | 'sms' | 'whatsapp'; ok: boolean; isSuccess: any }[] = [];
    const record = (type: string, channel: 'email' | 'sms' | 'whatsapp', ok: boolean, detail: string) =>
      results.push({ type, channel, ok, isSuccess: ok ? detail : { message: detail } });

    const emailJobs = emails.map(async (email) => {
      const href = email === sendMeetingDto.userEmail ? agentLink : link;
      const subject = claimInfo
        ? `Video Call for Processing Claim - Ticket ${claimInfo.TicketNO} , Loan No ${claimInfo.LoanNo} , Product ${claimInfo.productName}, Brand ${claimInfo.brand}`
        : `${sender} invited you to a video meeting`;
      const template = claimInfo
        ? `
        <div dir="ltr">
        <p>Dear Customer,</p>
        <p>
          This refers to your Claim -
          Ticket <strong>${this.html(claimInfo.TicketNO)}</strong>
          Loan <strong>${this.html(claimInfo.LoanNo)}</strong>.
          Customer Name <strong>${this.html(claimInfo.customername)}</strong>
          Product <strong>${this.html(claimInfo.productName)}</strong>
          Brand <strong>${this.html(claimInfo.brand)}</strong>.
        </p>
        <p>You are requested to join the Video Meeting via the weblink below:</p>
        <p>📍 Meeting Link: <a href="${this.html(href)}">Click Here</a></p>
        <p>
          Regards<br>
          ${this.html(sender)}<br>
          Customer Service Executive<br>
          Infinity Assurance Solutions Pvt. Ltd.
        </p>
        </div>`
        : `
        <div dir="ltr">
        <p>Hello,</p>
        <p><strong>${this.html(sender)}</strong> has invited you to join a video meeting that is in progress now.</p>
        <p>📍 Meeting Link: <a href="${this.html(href)}">Click here to join</a></p>
        <p>
          Regards<br>
          ${this.html(sender)}<br>
          Infinity Assurance Solutions Pvt. Ltd.
        </p>
        </div>`;
      try {
        // Values are already escaped above; keep Handlebars from reading {{ }} in them.
        const res = await this.withTimeout(
          this.helperService.sendEmail(template.replace(/{{/g, '\\{{'), { name: 'Customer' }, email, subject),
          25000,
          'email',
        );
        const ok = res === 'Email sent successfully';
        record(email, 'email', ok, ok ? 'Email sent' : (res as any)?.message || 'Email could not be sent');
      } catch (err: any) {
        record(email, 'email', false, err?.message || 'Email could not be sent');
      }
    });

    const phoneJobs = mobiles.map(async (mobile) => {
      const href = mobile === sendMeetingDto.userMobile ? agentLink : link;
      // Same wording as the registered (DLT) SMS template; only its values change.
      const ticket = claimInfo?.TicketNO ?? (quNumber || 'NA');
      const message = `Hi, Pls Join VIDEO CALL Ticket No. ${ticket} via link ${href} 123456. Call Infinity Customer Care 8447882424 between 9AM-6PM Mon-Sat excluding holidays`;

      const sms = (async () => {
        try {
          const res = await this.withTimeout(
            this.helperService.sendSmsChecked(mobile, message, '1107170365802623901'),
            20000,
            'SMS',
          );
          record(mobile, 'sms', res.ok, res.ok ? 'SMS sent' : 'The SMS gateway did not accept the message');
        } catch (err: any) {
          record(mobile, 'sms', false, err?.message || 'SMS could not be sent');
        }
      })();
      const whatsapp = (async () => {
        try {
          const res: any = await this.withTimeout(
            this.whatsappService.sendMeetingLink(mobile, href),
            20000,
            'WhatsApp',
          );
          const ok = !!res && res.success !== false && !res.errorMessage && !(res instanceof Error);
          record(`whatsapp:${mobile}`, 'whatsapp', ok, ok ? 'WhatsApp sent' : 'WhatsApp message could not be sent');
        } catch (err: any) {
          record(`whatsapp:${mobile}`, 'whatsapp', false, err?.message || 'WhatsApp message could not be sent');
        }
      })();
      await Promise.all([sms, whatsapp]);
    });

    await Promise.all([...emailJobs, ...phoneJobs]);

    // ── One clear answer ──
    const sentTo = (channel: 'email' | 'sms' | 'whatsapp') =>
      results.filter((r) => r.channel === channel && r.ok).map((r) => r.type.replace(/^whatsapp:/, ''));
    const failed = results.filter((r) => !r.ok);
    const parts: string[] = [];
    if (sentTo('email').length) parts.push(`email to ${sentTo('email').join(', ')}`);
    if (sentTo('sms').length) parts.push(`SMS to ${sentTo('sms').join(', ')}`);
    if (sentTo('whatsapp').length) parts.push(`WhatsApp to ${sentTo('whatsapp').join(', ')}`);
    const failText = failed
      .map((r) => `${r.channel === 'email' ? 'Email' : r.channel === 'sms' ? 'SMS' : 'WhatsApp'} to ${r.type.replace(/^whatsapp:/, '')}`)
      .join(', ');

    const anyOk = parts.length > 0;
    // A phone counts as reached when either SMS or WhatsApp got through.
    const message = !anyOk
      ? `The meeting link could not be sent (${failText}). Please check the details and try again.`
      : failed.length
        ? `Meeting link sent by ${parts.join('; ')}. Not sent: ${failText}.`
        : `Meeting link sent by ${parts.join('; ')}.`;

    return {
      statusCode: anyOk ? 200 : 502,
      isSuccess: anyOk,
      message,
      data: results.map(({ type, channel, ok, isSuccess }) => ({ type, channel, ok, isSuccess })),
    };
  }

  /** Reject if `p` takes longer than `ms`, so a hung provider cannot hang the request. */
  private withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
    let timer: NodeJS.Timeout | undefined;
    return Promise.race([
      p,
      new Promise<T>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${what} timed out`)), ms);
      }),
    ]).finally(() => clearTimeout(timer));
  }

  /** `link` with extra query parameters (it may already have some). */
  private withParams(link: string, params: Record<string, string>): string {
    try {
      const url = new URL(link);
      for (const [k, v] of Object.entries(params)) if (v) url.searchParams.set(k, v);
      return url.toString();
    } catch {
      return link;
    }
  }
  // =========================
  // CUSTOM EMAIL INVITE (no ticket / claim required)
  // =========================
  @Post('/send_custom_invite')
  async sendCustomInvite(
    @Body() dto: SendCustomInviteDTO,
    @Headers('authorization') authorization?: string,
  ) {
    // The organiser is whoever is signed in, never whatever `hostEmail` the
    // request names: that email decides who can see, move and cancel the
    // meeting, and receives its host link.
    //
    // Signed out (the agent portal has no account) the link can still be
    // emailed straight away, but nothing is filed under a host and nothing is
    // scheduled, since there would be no owner to manage it.
    const me = await this.signedInEmail(authorization);
    if (!me && dto.scheduleAt) return PersonInfoController.NOT_SIGNED_IN;
    dto.hostEmail = me ?? undefined;
    if (!me) dto.hostLink = undefined;

    // The organiser's host link carries the room's host key, so opening it on
    // any device joins as host. The key is only ever put in when the caller
    // proves they created the room by sending that same key back (it is handed
    // out once, by /meeting/create, to the creator). Anyone else — a guest who
    // signs in and re-invites to someone else's link — gets no key.
    const inviteRoomId = this.roomIdOf(dto.meetingLink);
    const provenHost =
      !!me && !!inviteRoomId && this.roomKeys.isHostKey(inviteRoomId, dto.hostKey);
    dto.hostLink = me
      ? this.hostLinkFor(dto.meetingLink, provenHost ? dto.hostKey : undefined, dto.participantName)
      : undefined;
    // Never stored or forwarded beyond this point.
    delete dto.hostKey;

    // Log the meeting and who it went to before anything is sent, so the
    // dashboard and the free-meeting count reflect it even if delivery later
    // fails. Keyed on room id, so re-inviting does not create a second row.
    const meetingId = await this.recordInvitedMeeting(dto);

    // The organizer's host link is always sent immediately (even when the
    // invitee emails are scheduled for later) so they can save / start it now.
    let hostEmailSent = false;
    if (dto.hostEmail && dto.hostLink) {
      try {
        const r = await this.dispatchHostEmail(dto);
        hostEmailSent = !!r;
      } catch {
        hostEmailSent = false;
      }
    }

    if (dto.scheduleAt) {
      const meetingAt = new Date(dto.scheduleAt);

      if (Number.isNaN(meetingAt.getTime())) {
        return {
          statusCode: 400,
          isSuccess: false,
          message: 'Invalid scheduleAt datetime',
          data: null,
        };
      }

      if (meetingAt.getTime() <= Date.now()) {
        return {
          statusCode: 400,
          isSuccess: false,
          message: 'scheduleAt must be a future datetime',
          data: null,
        };
      }

      // Scheduling a meeting that is already booked (same link: the time was
      // changed on the plan page and Schedule pressed again) moves that booking
      // and sends everyone a calendar update, instead of adding a second
      // booking and a second round of invitations.
      const moved = await this.moveExistingBooking(dto, meetingId, meetingAt, me!, hostEmailSent);
      if (moved) return moved;

      // Tell everyone NOW, carrying a calendar event for the future time.
      //
      // This used to queue the notice to go out AT the meeting's start, which
      // meant nobody was told about the meeting until it was already beginning
      // and the calendar entry only appeared at that moment. Scheduling a
      // meeting has to put it in people's calendars straight away — that is the
      // whole point of scheduling it.
      const invite = await this.dispatchCustomInvite(dto);

      // The invite itself lands shortly before the meeting. The calendar entry
      // carries its own 10-minute alarm, so this also covers anyone who never
      // added it.
      const REMINDER_LEAD_MS = 10 * 60 * 1000;
      const remindAt = new Date(
        Math.max(
          meetingAt.getTime() - REMINDER_LEAD_MS,
          Date.now() + 60 * 1000,
        ),
      );

      const scheduled = this.meetingSchedulerService.scheduleMeeting(
        remindAt,
        async () => this.dispatchReminder(dto),
        {
          meetingId: meetingId ?? undefined,
          uid: this.meetingUid(dto.meetingLink),
          meetingLink: dto.meetingLink,
          title: dto.title?.trim() || undefined,
          hostName: dto.participantName?.trim() || undefined,
          hostEmail: dto.hostEmail?.trim().toLowerCase() || undefined,
          // Kept so the organiser's own scheduled list can hand the host key
          // back on another device (see listScheduledMeetings).
          hostLink: dto.hostLink || undefined,
          emails: dto.emails ?? [],
          durationMinutes:
            Number(dto.durationMinutes) > 0 ? Number(dto.durationMinutes) : 60,
          meetingAt: meetingAt.toISOString(),
        },
      );

      return {
        statusCode: 200,
        isSuccess: true,
        message: hostEmailSent
          ? 'Meeting scheduled. Invitations have been sent, a reminder will follow 10 minutes before the start, and your host link has been emailed to you.'
          : 'Meeting scheduled. Invitations have been sent and a reminder will follow 10 minutes before the start.',
        data: {
          ...scheduled,
          meetingAt: meetingAt.toISOString(),
          hostEmailSent,
          invite: (invite as any)?.data ?? null,
        },
      };
    }

    const res = await this.dispatchCustomInvite(dto);

    // "Send invite now" on a meeting that is already booked: the pending
    // reminder stays where it is, but the list must stop calling it Scheduled.
    if ((res as any)?.isSuccess) {
      this.meetingSchedulerService.markInvited(dto.meetingLink);
    }

    return { ...res, data: { result: (res as any)?.data, hostEmailSent } };
  }

  /**
   * The organiser's host link: the meeting link plus host=1, the organiser's
   * name and — only when given (proven by the caller) — the room's host key.
   * Any key already in the link is dropped first, so a key can never be
   * smuggled in through the link itself.
   */
  private hostLinkFor(meetingLink: string, hostKey?: string, hostName?: string): string | undefined {
    try {
      const url = new URL(meetingLink);
      if (!url.searchParams.get('roomId')) return undefined;
      url.searchParams.delete('hk');
      url.searchParams.set('host', '1');
      if (hostName?.trim()) url.searchParams.set('hn', hostName.trim());
      else url.searchParams.delete('hn');
      if (hostKey) url.searchParams.set('hk', hostKey);
      return url.toString();
    } catch {
      return undefined;
    }
  }

  private hasHostKey(link?: string): boolean {
    try {
      return !!new URL(link ?? '').searchParams.get('hk');
    } catch {
      return false;
    }
  }

  /**
   * When this meeting already has a booking of this organiser's, move it to
   * `meetingAt` (same as Reschedule) and tell everyone with a calendar
   * update. Returns the response to send, or null to book it as new.
   */
  private async moveExistingBooking(
    dto: SendCustomInviteDTO,
    meetingId: number | null,
    meetingAt: Date,
    me: string,
    hostEmailSent: boolean,
  ) {
    if (!meetingId) return null;
    const existing = await this.jobsRepo.latestForMeeting(meetingId);
    if (!existing) return null;

    let prev: ScheduleMeta = {};
    try {
      prev = existing.Payload ? JSON.parse(existing.Payload) : {};
    } catch {
      prev = {};
    }
    // Someone else's booking on this room is never touched.
    if (prev.hostEmail && String(prev.hostEmail).toLowerCase() !== me) return null;

    const scheduleId = String(existing.ScheduleGuid);
    const live = this.meetingSchedulerService.getJobStatus(scheduleId);
    const status = live?.status ?? existing.Status;
    if (status === 'running') {
      return {
        statusCode: 409,
        isSuccess: false,
        message:
          'The reminder for this meeting is being sent right now. Please try again in a moment.',
        data: null,
      };
    }

    // Guests already invited stay invited; anyone newly added joins them.
    const emails = Array.from(
      new Set(
        [...(prev.emails ?? []), ...(dto.emails ?? [])]
          .map((e) => (e ?? '').trim().toLowerCase())
          .filter(Boolean),
      ),
    );
    const nextMeta: ScheduleMeta = {
      ...prev,
      meetingId,
      uid: prev.uid || this.meetingUid(dto.meetingLink),
      meetingLink: dto.meetingLink,
      title: dto.title?.trim() || prev.title,
      hostName: dto.participantName?.trim() || prev.hostName,
      hostEmail: me,
      // A link that carries the host key beats one that does not (e.g. the plan
      // page was reloaded and no longer holds the key).
      hostLink: this.hasHostKey(dto.hostLink)
        ? dto.hostLink
        : this.hasHostKey(prev.hostLink)
          ? prev.hostLink
          : dto.hostLink || prev.hostLink,
      emails,
      durationMinutes:
        Number(dto.durationMinutes) > 0 ? Number(dto.durationMinutes) : prev.durationMinutes ?? 60,
      meetingAt: meetingAt.toISOString(),
    };

    const REMINDER_LEAD_MS = 10 * 60 * 1000;
    const remindAt = new Date(
      Math.max(meetingAt.getTime() - REMINDER_LEAD_MS, Date.now() + 60 * 1000),
    );
    const reminderDto = { ...dto, emails } as SendCustomInviteDTO;

    const revived = this.meetingSchedulerService.revive(
      scheduleId,
      remindAt,
      nextMeta,
      async () => this.dispatchReminder(reminderDto),
      existing.Status,
    );
    if (!revived.ok) return null;
    // Persist the new time and details with the booking, so the list shows them.
    this.meetingSchedulerService.updateMeta(scheduleId, nextMeta);

    const notified = await this.sendCalendarUpdate(nextMeta, meetingAt, 'REQUEST');
    return {
      statusCode: 200,
      isSuccess: true,
      message:
        (notified
          ? 'This meeting was already scheduled, so it has been moved to the new time and everyone has been sent an updated calendar invitation.'
          : 'This meeting was already scheduled, so it has been moved to the new time.') +
        (hostEmailSent ? ' Your host link has been emailed to you.' : ''),
      data: {
        scheduleId,
        runAt: remindAt.toISOString(),
        meetingAt: meetingAt.toISOString(),
        rescheduled: true,
        hostEmailSent,
      },
    };
  }

  /**
   * Write the meeting row plus its invitee rows for an invite request.
   *
   * Returns the meeting id, or null when the write failed — sending must never
   * be blocked by a logging problem, so callers treat null as "carry on".
   */
  private async recordInvitedMeeting(
    dto: SendCustomInviteDTO,
  ): Promise<number | null> {
    try {
      let roomId = '';
      try {
        roomId = new URL(dto.meetingLink).searchParams.get('roomId') ?? '';
      } catch {
        /* unparseable link — nothing to key on */
      }
      if (!roomId) return null;

      const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
      const clean = (list?: string[]) =>
        Array.from(
          new Set(
            (list ?? [])
              .map((e) => (e ?? '').trim().toLowerCase())
              .filter((e) => emailRegex.test(e)),
          ),
        );

      const to = clean(dto.emails);
      const cc = clean(dto.cc);
      const whenSource = dto.scheduleAt || dto.meetingTime;
      const start = whenSource ? new Date(whenSource) : null;

      const meetingId = await this.meetingsRepo.recordMeeting({
        roomId,
        hostName: dto.participantName?.trim() || null,
        hostEmail: dto.hostEmail?.trim().toLowerCase() || null,
        title: dto.title?.trim() || null,
        meetingLink: dto.meetingLink,
        hostLink: dto.hostLink ?? null,
        calendarUid: this.meetingUid(dto.meetingLink),
        scheduledStart: start && !Number.isNaN(start.getTime()) ? start : null,
        durationMinutes:
          Number(dto.durationMinutes) > 0 ? Number(dto.durationMinutes) : null,
        meetingType: dto.scheduleAt ? 'scheduled' : 'instant',
      });

      if (meetingId) {
        await this.meetingsRepo.recordParticipants(meetingId, [
          ...(dto.hostEmail
            ? [
                {
                  email: dto.hostEmail.trim().toLowerCase(),
                  name: dto.participantName ?? null,
                  role: 'host',
                  channel: 'to',
                },
              ]
            : []),
          ...to.map((email) => ({ email, role: 'guest', channel: 'to' })),
          ...cc.map((email) => ({ email, role: 'guest', channel: 'cc' })),
        ]);
      }

      return meetingId;
    } catch (err) {
      console.error('Could not log the invited meeting', err);
      return null;
    }
  }

  /**
   * Re-arm invite timers that were pending when the process last stopped.
   *
   * The stored payload is the original invite request, so feeding it back
   * through dispatchCustomInvite reconstructs exactly the work that was queued.
   */
  async onModuleInit(): Promise<void> {
    await this.meetingSchedulerService.restorePending(
      (payload) => async () =>
        this.dispatchCustomInvite(payload as SendCustomInviteDTO),
    );
  }

  /**
   * Every scheduled meeting, soonest first.
   *
   * Read from the database rather than the in-process timer map, so the list
   * still shows everything after a restart. Live status changes are mirrored
   * into the table as they happen, so the two agree.
   */
  @Get('/scheduled_meetings')
  async listScheduledMeetings(
    @Headers('authorization') authorization?: string,
  ) {
    // Only the signed-in account's own meetings. The old `?hostEmail=` filter
    // was optional and caller-chosen, so an empty one listed every host's
    // meetings, links and guest emails.
    const hostEmail = await this.signedInEmail(authorization);
    if (!hostEmail) return PersonInfoController.NOT_SIGNED_IN;

    const rows = await this.jobsRepo.listForHost(hostEmail);

    const parsed = rows.map((r: any) => {
      let payload: any = {};
      try {
        payload = r.Payload ? JSON.parse(r.Payload) : {};
      } catch {
        /* a malformed payload should not hide the row */
      }
      return { r, payload };
    });

    const data = parsed
      // Belt and braces: the job's own organiser must match too, not just the
      // meeting row it is attached to.
      .filter(
        ({ payload }) =>
          !payload.hostEmail ||
          String(payload.hostEmail).toLowerCase() === hostEmail,
      )
      .map(({ r, payload }) => {
        return {
          scheduleId: r.ScheduleGuid,
          // The stored RunAt is the reminder; people care about the meeting.
          runAt: payload.meetingAt ?? r.RunAt,
          reminderAt: r.RunAt,
          createdAt: r.CreatedDate,
          status: r.Status,
          completedAt: r.CompletedAt,
          error: r.LastError,
          meta: {
            uid: r.CalendarUID,
            meetingLink: r.MeetingLink,
            title: r.Title,
            hostName: r.HostName,
            hostEmail: r.HostEmail,
            emails: payload.emails ?? [],
            durationMinutes: r.DurationMinutes,
            // Only the payload knows the guests have already been emailed; the
            // row's own status stays 'scheduled' until the reminder fires.
            invitedAt: payload.invitedAt ?? null,
            // The organiser's host link, with the room's host key, so they can
            // start as host from another device. Owner-only by the filter above.
            hostLink: payload.hostLink ?? null,
          },
        };
      });

    // Anything this process queued but could not persist (no room id on the
    // link) would otherwise be invisible, so fold it in.
    const known = new Set(data.map((d) => String(d.scheduleId).toLowerCase()));
    const inMemory = this.meetingSchedulerService
      .listJobs({ hostEmail })
      .filter((j) => !known.has(String(j.scheduleId).toLowerCase()));

    return {
      statusCode: 200,
      isSuccess: true,
      message: 'OK',
      data: [...data, ...inMemory].sort((a, b) =>
        String(a.runAt).localeCompare(String(b.runAt)),
      ),
    };
  }

  /**
   * Move a scheduled meeting to a new time.
   *
   * Anyone already holding the calendar invite gets an update carrying the same
   * UID and a higher SEQUENCE, so their existing event moves instead of a
   * second one appearing beside it.
   */
  @Post('/reschedule_meeting')
  async rescheduleMeeting(
    @Body() body: { scheduleId?: string; newTime?: string; notify?: boolean },
    @Headers('authorization') authorization?: string,
  ) {
    const me = await this.signedInEmail(authorization);
    if (!me) return PersonInfoController.NOT_SIGNED_IN;

    const scheduleId = (body?.scheduleId ?? '').trim();
    const runAt = new Date(body?.newTime ?? '');

    if (!scheduleId) {
      return {
        statusCode: 400,
        isSuccess: false,
        message: 'scheduleId is required',
        data: null,
      };
    }
    if (Number.isNaN(runAt.getTime())) {
      return {
        statusCode: 400,
        isSuccess: false,
        message: 'Invalid newTime',
        data: null,
      };
    }
    if (runAt.getTime() <= Date.now()) {
      return {
        statusCode: 400,
        isSuccess: false,
        message: 'Please select a future date and time.',
        data: null,
      };
    }

    // The meeting's details: from the live timer if this process has it,
    // otherwise from the stored row (a reminder that already ran, failed, or
    // was lost when the server restarted can still be moved).
    const live = this.meetingSchedulerService.getJobStatus(scheduleId);
    let meta: ScheduleMeta | null = (live?.meta as ScheduleMeta) ?? null;
    let storedStatus: string | undefined;
    if (!meta) {
      const row = await this.jobsRepo.loadOne(scheduleId);
      if (row) {
        storedStatus = row.Status;
        try {
          meta = {
            ...(row.Payload ? JSON.parse(row.Payload) : {}),
            meetingId: row.MeetingID,
          };
        } catch {
          meta = { meetingId: row.MeetingID };
        }
      }
    }
    // Someone else's meeting is answered exactly like a missing one, so ids
    // cannot be probed.
    if (!meta || !this.ownsJob({ meta }, me)) {
      return {
        statusCode: 404,
        isSuccess: false,
        message:
          'This scheduled meeting could not be found. It may have been cancelled.',
        data: null,
      };
    }

    // The user picks the meeting's new time; the job itself is a reminder, so
    // it is re-armed shortly before that rather than exactly on it.
    const REMINDER_LEAD_MS = 10 * 60 * 1000;
    const remindAt = new Date(
      Math.max(runAt.getTime() - REMINDER_LEAD_MS, Date.now() + 60 * 1000),
    );

    const nextMeta: ScheduleMeta = { ...meta, meetingAt: runAt.toISOString() };
    // Rebuilt from the meeting's details so the reminder states the new time.
    const reminderDto = {
      meetingLink: nextMeta.meetingLink,
      emails: nextMeta.emails ?? [],
      title: nextMeta.title,
      participantName: nextMeta.hostName,
      hostEmail: nextMeta.hostEmail,
      durationMinutes: nextMeta.durationMinutes,
      scheduleAt: runAt.toISOString(),
    } as unknown as SendCustomInviteDTO;

    const moved = this.meetingSchedulerService.revive(
      scheduleId,
      remindAt,
      nextMeta,
      async () => this.dispatchReminder(reminderDto),
      storedStatus,
    );
    if (!moved.ok) {
      return {
        statusCode: 409,
        isSuccess: false,
        message:
          moved.reason === 'cancelled'
            ? 'This meeting was cancelled, so it cannot be rescheduled.'
            : moved.reason === 'running'
              ? 'The reminder for this meeting is being sent right now. Please try again in a moment.'
              : `This meeting cannot be rescheduled (${moved.reason}).`,
        data: null,
      };
    }
    // Saves the new meeting time with the row, so the list shows it.
    this.meetingSchedulerService.updateMeta(scheduleId, {
      meetingAt: nextMeta.meetingAt,
    });

    let notified = false;
    if (body?.notify !== false) {
      notified = await this.sendCalendarUpdate(nextMeta, runAt, 'REQUEST');
    }

    return {
      statusCode: 200,
      isSuccess: true,
      message: notified
        ? 'The meeting has been rescheduled and all participants have been notified.'
        : 'The meeting has been rescheduled.',
      data: { scheduleId, runAt: runAt.toISOString(), notified },
    };
  }

  /** Cancel a scheduled meeting and withdraw the calendar event. */
  @Post('/cancel_meeting')
  async cancelMeeting(
    @Body() body: { scheduleId?: string; notify?: boolean },
    @Headers('authorization') authorization?: string,
  ) {
    const me = await this.signedInEmail(authorization);
    if (!me) return PersonInfoController.NOT_SIGNED_IN;

    const scheduleId = (body?.scheduleId ?? '').trim();
    if (!scheduleId) {
      return {
        statusCode: 400,
        isSuccess: false,
        message: 'scheduleId is required',
        data: null,
      };
    }

    // From the live timer if this process has it, otherwise from the stored
    // row (a meeting whose reminder already went out is only there).
    const live = this.meetingSchedulerService.getJobStatus(scheduleId);
    let meta: ScheduleMeta | null = (live?.meta as ScheduleMeta) ?? null;
    let storedStatus: string | undefined;
    if (!meta) {
      const row = await this.jobsRepo.loadOne(scheduleId);
      if (row) {
        storedStatus = row.Status;
        try {
          meta = row.Payload ? JSON.parse(row.Payload) : {};
        } catch {
          meta = {};
        }
      }
    }
    if (!meta || !this.ownsJob({ meta }, me)) {
      return {
        statusCode: 404,
        isSuccess: false,
        message:
          'This scheduled meeting could not be found. It may have been cancelled.',
        data: null,
      };
    }

    // Once a meeting has started it can no longer be called off from here.
    const startsAt = new Date(meta.meetingAt ?? live?.runAt ?? '');
    if (!Number.isNaN(startsAt.getTime()) && startsAt.getTime() <= Date.now()) {
      return {
        statusCode: 409,
        isSuccess: false,
        message: 'This meeting has already started, so it can no longer be cancelled.',
        data: null,
      };
    }

    const stopped = this.meetingSchedulerService.cancel(scheduleId, storedStatus);
    if (!stopped.ok) {
      return {
        statusCode: 409,
        isSuccess: false,
        message:
          stopped.reason === 'cancelled'
            ? 'This meeting has already been cancelled.'
            : stopped.reason === 'running'
              ? 'The reminder for this meeting is being sent right now. Please try again in a moment.'
              : `This meeting cannot be cancelled (${stopped.reason}).`,
        data: null,
      };
    }

    let notified = false;
    if (body?.notify !== false) {
      notified = await this.sendCalendarUpdate(meta, startsAt, 'CANCEL');
    }

    return {
      statusCode: 200,
      isSuccess: true,
      message: notified
        ? 'The meeting has been cancelled and all participants have been notified.'
        : 'The meeting has been cancelled.',
      data: { scheduleId, notified },
    };
  }

  /**
   * The room's host key, for the account that organised the meeting.
   *
   * Host rights in a call come from this key, which /meeting/create hands to
   * the creating tab only. Without it, the creator coming back later — after
   * Leave, in a new tab, or on another device — was put in the waiting room of
   * their own meeting as a guest. The key goes only to the signed-in account
   * recorded as the meeting's host (or the organiser of one of its scheduled
   * jobs); everyone else gets 403 and joins as a guest, as before.
   */
  @Get('/host_key')
  async hostKey(
    @Query('roomId') roomIdParam?: string,
    @Headers('authorization') authorization?: string,
  ) {
    const me = await this.signedInEmail(authorization);
    if (!me) return PersonInfoController.NOT_SIGNED_IN;

    const roomId = (roomIdParam ?? '').trim();
    if (!roomId || roomId.length > 100) {
      return { statusCode: 400, isSuccess: false, message: 'roomId is required', data: null };
    }

    let owner = false;
    const row = await this.meetingsRepo.findByRoomId(roomId);
    if (
      row &&
      (row.MeetingType ?? '').toLowerCase() !== 'agent' &&
      (row.HostEmail ?? '').trim().toLowerCase() === me
    ) {
      owner = true;
    }
    if (!owner) {
      // A booking this account made for the room counts too.
      const needle = roomId.toLowerCase();
      const jobs = await this.jobsRepo.listForHost(me).catch(() => [] as any[]);
      owner = jobs.some(
        (j: any) =>
          String(j?.RoomID || this.roomIdOf(j?.MeetingLink)).toLowerCase() === needle,
      );
    }
    if (!owner) {
      return {
        statusCode: 403,
        isSuccess: false,
        message: 'Only the meeting organiser can join as host.',
        data: null,
      };
    }

    return {
      statusCode: 200,
      isSuccess: true,
      message: 'OK',
      data: { roomId, hostKey: this.roomKeys.hostKeyFor(roomId) },
    };
  }

  /**
   * Delete a past meeting from the organiser's lists.
   *
   * Only meetings that are over (ended, or cancelled): an upcoming or live one
   * is cancelled or rescheduled instead. Nothing is sent to anyone — the
   * meeting already happened.
   */
  @Post('/delete_meeting')
  async deleteMeeting(
    @Body() body: { scheduleId?: string },
    @Headers('authorization') authorization?: string,
  ) {
    const me = await this.signedInEmail(authorization);
    if (!me) return PersonInfoController.NOT_SIGNED_IN;

    const scheduleId = (body?.scheduleId ?? '').trim();
    if (!scheduleId) {
      return { statusCode: 400, isSuccess: false, message: 'scheduleId is required', data: null };
    }

    // From the live timer if this process has it, else from the stored row.
    const live = this.meetingSchedulerService.getJobStatus(scheduleId);
    let meta: ScheduleMeta | null = (live?.meta as ScheduleMeta) ?? null;
    let status: string | undefined = live?.status;
    if (!meta) {
      const row = await this.jobsRepo.loadOne(scheduleId);
      if (row) {
        status = row.Status;
        try {
          meta = row.Payload ? JSON.parse(row.Payload) : {};
        } catch {
          meta = {};
        }
      }
    }

    // Someone else's meeting is answered exactly like a missing one.
    if (!meta || status === 'deleted' || !this.ownsJob({ meta }, me)) {
      return {
        statusCode: 404,
        isSuccess: false,
        message: 'This meeting could not be found. It may already have been deleted.',
        data: null,
      };
    }

    const start = new Date(meta.meetingAt ?? live?.runAt ?? '');
    const minutes = Number(meta.durationMinutes) > 0 ? Number(meta.durationMinutes) : 60;
    const ended = !Number.isNaN(start.getTime()) && start.getTime() + minutes * 60000 <= Date.now();
    if (status !== 'cancelled' && !ended) {
      return {
        statusCode: 409,
        isSuccess: false,
        message: 'Only past meetings can be deleted. Cancel or reschedule an upcoming meeting instead.',
        data: null,
      };
    }

    const removed = this.meetingSchedulerService.remove(scheduleId);
    if (!removed.ok) {
      return {
        statusCode: 409,
        isSuccess: false,
        message: 'This meeting is busy right now. Please try again in a moment.',
        data: null,
      };
    }

    return {
      statusCode: 200,
      isSuccess: true,
      message: 'The meeting has been deleted.',
      data: { scheduleId },
    };
  }

  /**
   * Delete every past meeting (ended or cancelled) of the signed-in organiser.
   * Upcoming and live meetings are left alone; nothing is sent to anyone.
   */
  @Post('/delete_past_meetings')
  async deletePastMeetings(@Headers('authorization') authorization?: string) {
    const me = await this.signedInEmail(authorization);
    if (!me) return PersonInfoController.NOT_SIGNED_IN;

    const now = Date.now();
    const isPast = (status: string | undefined, meetingAt: unknown, minutes: unknown) => {
      if (status === 'running' || status === 'deleted') return false;
      if (status === 'cancelled') return true;
      const start = new Date(String(meetingAt ?? '')).getTime();
      const mins = Number(minutes) > 0 ? Number(minutes) : 60;
      return !Number.isNaN(start) && start + mins * 60000 <= now;
    };

    // Only this organiser's rows (listForHost filters on the signed-in email).
    const ids = new Set<string>();
    for (const r of await this.jobsRepo.listForHost(me)) {
      let p: any = {};
      try { p = r.Payload ? JSON.parse(r.Payload) : {}; } catch { p = {}; }
      if (isPast(r.Status, p.meetingAt ?? r.RunAt, r.DurationMinutes ?? p.durationMinutes)) {
        ids.add(String(r.ScheduleGuid));
      }
    }
    // Anything only this process knows about (never persisted).
    for (const j of this.meetingSchedulerService.listJobs({ hostEmail: me })) {
      if (isPast(j.status, j.runAt, (j.meta as any)?.durationMinutes)) ids.add(String(j.scheduleId));
    }

    let deleted = 0;
    for (const id of ids) {
      if (this.meetingSchedulerService.remove(id).ok) deleted += 1;
    }

    return {
      statusCode: 200,
      isSuccess: true,
      message: deleted === 0
        ? 'There are no past meetings to delete.'
        : `${deleted} past meeting${deleted === 1 ? '' : 's'} deleted.`,
      data: { deleted },
    };
  }

  /**
   * Short "starting soon" nudge for a meeting whose invite already went out.
   *
   * Deliberately carries no calendar attachment: the event is already in
   * everyone's calendar from the original invite, and sending another REQUEST
   * here would just be a second copy of the same thing.
   */
  private async dispatchReminder(dto: SendCustomInviteDTO) {
    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    const recipients = Array.from(
      new Set(
        [...(dto.emails ?? []), ...(dto.cc ?? []), dto.hostEmail ?? '']
          .map((e) => (e ?? '').trim())
          .filter((e) => emailRegex.test(e)),
      ),
    );
    if (recipients.length === 0) {
      return {
        statusCode: 200,
        isSuccess: false,
        message: 'No recipients',
        data: null,
      };
    }

    const hostName = dto.participantName?.trim() || 'Host';
    const title = dto.title?.trim() || `${hostName} - Video meeting`;
    const whenText = this.formatWhen(dto.scheduleAt || dto.meetingTime);

    const template = `
      <div dir="ltr">
        <p>Hello,</p>
        <p>A quick reminder: <strong>${this.html(title)}</strong> starts shortly.</p>
        <p style="margin:0 0 8px"><strong>When:</strong> ${whenText}</p>
        <p>Meeting Link: <a href="${this.html(dto.meetingLink)}">Click here to join</a></p>
        <p>
          Regards<br>
          ${this.html(hostName)}<br>
          Infinity Assurance Solutions Pvt. Ltd.
        </p>
      </div>
    `;

    const res = await this.helperService.sendEmail(
      template,
      { name: 'Guest' },
      recipients.join(', '),
      `Starting soon: ${title}`,
      undefined,
      undefined,
    );

    return {
      statusCode: 200,
      isSuccess: res === 'Email sent successfully',
      message: 'Reminder sent',
      data: { recipients },
    };
  }

  /**
   * Email a calendar update (a move or a withdrawal) for an existing meeting.
   *
   * Reuses the meeting's UID with a bumped SEQUENCE, which is what makes a
   * calendar treat this as the same event rather than a new one.
   */
  private async sendCalendarUpdate(
    meta: {
      uid?: string;
      meetingLink?: string;
      title?: string;
      hostName?: string;
      hostEmail?: string;
      emails?: string[];
      durationMinutes?: number;
    },
    start: Date,
    method: 'REQUEST' | 'CANCEL',
  ): Promise<boolean> {
    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    const recipients = Array.from(
      new Set(
        [...(meta.emails ?? []), meta.hostEmail ?? '']
          .map((e) => (e ?? '').trim())
          .filter((e) => emailRegex.test(e)),
      ),
    );
    if (recipients.length === 0) return false;

    const uid = meta.uid || this.meetingUid(meta.meetingLink ?? '');
    const sequence = await this.bumpCalendarSequence(meta.meetingLink, uid);
    const hostName = meta.hostName || 'Host';
    const title = meta.title || `${hostName} - Video meeting`;
    const whenText = this.formatWhen(start.toISOString());
    const cancelled = method === 'CANCEL';

    const template = cancelled
      ? `
      <div dir="ltr">
        <p>Hello,</p>
        <p><strong>${this.html(hostName)}</strong> has cancelled this meeting.</p>
        <p style="margin:0 0 8px"><strong>Meeting:</strong> ${this.html(title)}</p>
        <p style="margin:0 0 8px"><strong>Was scheduled for:</strong> ${whenText}</p>
        <p>It has been removed from your calendar. No action is needed.</p>
        <p>Regards<br>${this.html(hostName)}<br>Infinity Assurance Solutions Pvt. Ltd.</p>
      </div>`
      : `
      <div dir="ltr">
        <p>Hello,</p>
        <p><strong>${this.html(hostName)}</strong> has moved this meeting to a new time.</p>
        <p style="margin:0 0 8px"><strong>Meeting:</strong> ${this.html(title)}</p>
        <p style="margin:0 0 8px"><strong>New time:</strong> ${whenText}</p>
        <p>Meeting Link: <a href="${this.html(meta.meetingLink)}">Click here to join</a></p>
        <p>Your calendar entry has been updated automatically.</p>
        <p>Regards<br>${this.html(hostName)}<br>Infinity Assurance Solutions Pvt. Ltd.</p>
      </div>`;

    const ics = this.buildMeetingIcs({
      start,
      durationMinutes:
        meta.durationMinutes && meta.durationMinutes > 0
          ? meta.durationMinutes
          : 60,
      summary: title,
      description: cancelled
        ? 'This meeting has been cancelled.'
        : `Join: ${meta.meetingLink ?? ''}`,
      location: meta.meetingLink ?? '',
      organizerName: hostName,
      organizerEmail: 'no-reply@infinityassurance.com',
      attendees: recipients,
      uid,
      sequence,
      method,
    });

    try {
      const res = await this.helperService.sendEmail(
        template,
        { name: 'Guest' },
        recipients.join(', '),
        cancelled ? `Cancelled: ${title}` : `Updated: ${title}`,
        undefined,
        {
          method,
          filename: cancelled ? 'cancel.ics' : 'invite.ics',
          content: ics,
        },
      );
      return res === 'Email sent successfully';
    } catch {
      return false;
    }
  }

  /** Escape user-typed text before it goes into an email's HTML. */
  private html(s?: string | null): string {
    return String(s ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  /** Human-readable IST time string for the email body. */
  private formatWhen(source?: string): string {
    if (!source) return '';
    const when = new Date(source);
    if (Number.isNaN(when.getTime())) return '';
    return (
      when.toLocaleString('en-IN', {
        timeZone: 'Asia/Kolkata',
        weekday: 'short',
        day: '2-digit',
        month: 'short',
        year: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
        hour12: true,
      }) + ' (IST)'
    );
  }

  /** Send the organizer their private host link (joins as host). */
  private async dispatchHostEmail(dto: SendCustomInviteDTO) {
    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    const hostEmail = (dto.hostEmail ?? '').trim().toLowerCase();
    if (!emailRegex.test(hostEmail) || !dto.hostLink) return null;

    const inviterName = dto.participantName?.trim() || 'Host';
    const title = dto.title?.trim();
    const whenText = this.formatWhen(dto.meetingTime || dto.scheduleAt);

    const subject = title
      ? `You're hosting: ${title}`
      : 'Your meeting host link';

    const titleBlock = title
      ? `<p style="margin:0 0 8px"><strong>Meeting:</strong> ${this.html(title)}</p>`
      : '';
    const whenBlock = whenText
      ? `<p style="margin:0 0 8px"><strong>When:</strong> ${whenText}</p>`
      : '';

    const template = `
      <div dir="ltr">
        <p>Hi ${this.html(inviterName)},</p>
        <p>You're the host of this meeting. Use the private link below to start it and admit people from the waiting room.</p>
        ${titleBlock}
        ${whenBlock}
        <p>🎬 Host link (keep this private): <a href="${this.html(dto.hostLink)}">Start the meeting as host</a></p>
        <p style="color:#64748b;font-size:13px">Anyone who opens this link joins as a host, so don't forward it to guests — send them the regular invite instead.</p>
        <p>
          Regards<br>
          InfyMeet<br>
          Infinity Assurance Solutions Pvt. Ltd.
        </p>
      </div>
    `;

    let icalEvent:
      { method: string; filename: string; content: string } | undefined;
    const whenSource = dto.meetingTime || dto.scheduleAt;
    if (whenSource) {
      const start = new Date(whenSource);
      if (!Number.isNaN(start.getTime())) {
        const durationMinutes =
          Number(dto.durationMinutes) > 0 ? Number(dto.durationMinutes) : 60;
        const ics = this.buildMeetingIcs({
          start,
          durationMinutes,
          summary: title || `${inviterName} – Video meeting (host)`,
          description: `Host link: ${dto.hostLink}`,
          location: dto.hostLink,
          organizerName: inviterName,
          organizerEmail: 'no-reply@infinityassurance.com',
          attendees: [hostEmail],
          // Same UID as the invitee copy, so a host who is also on the invite
          // list ends up with one calendar event instead of two.
          uid: this.meetingUid(dto.meetingLink),
          sequence: await this.calendarSequence(dto.meetingLink),
        });
        icalEvent = { method: 'REQUEST', filename: 'invite.ics', content: ics };
      }
    }

    return this.helperService.sendEmail(
      template,
      { name: 'Host' },
      hostEmail,
      subject,
      undefined,
      icalEvent,
    );
  }

  private async dispatchCustomInvite(dto: SendCustomInviteDTO) {
    const { meetingLink, participantName, subject, message, title } = dto;

    // Normalise + validate emails (drop blanks / non-emails / duplicates).
    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    const clean = (list?: string[]) =>
      Array.from(
        new Set(
          (list ?? [])
            .map((e) => (e ?? '').trim().toLowerCase())
            .filter((e) => emailRegex.test(e)),
        ),
      );

    const emails = clean(dto.emails);
    // CC recipients (exclude any that are already in the To list).
    const cc = clean(dto.cc).filter((e) => !emails.includes(e));

    if (!meetingLink || !/^https?:\/\//i.test(meetingLink.trim())) {
      return {
        statusCode: 400,
        isSuccess: false,
        message: 'A valid meeting link is required',
        data: null,
      };
    }

    if (emails.length === 0) {
      return {
        statusCode: 400,
        isSuccess: false,
        message: 'At least one valid email is required',
        data: null,
      };
    }

    const inviterName = participantName?.trim() || 'InfyMeet';
    const mailSubject =
      subject?.trim() ||
      (title?.trim()
        ? `Invitation: ${title.trim()}`
        : `${inviterName} has invited you to a video meeting`);

    const titleBlock = title?.trim()
      ? `<p style="margin:0 0 8px"><strong>Meeting:</strong> ${this.html(title.trim())}</p>`
      : '';

    // Always show the scheduled meeting time when available (independent of
    // when the email itself is sent). Format in IST for consistency.
    const whenSource = dto.meetingTime || dto.scheduleAt;
    let whenBlock = '';
    if (whenSource) {
      const when = new Date(whenSource);
      if (!Number.isNaN(when.getTime())) {
        const whenText = when.toLocaleString('en-IN', {
          timeZone: 'Asia/Kolkata',
          weekday: 'short',
          day: '2-digit',
          month: 'short',
          year: 'numeric',
          hour: '2-digit',
          minute: '2-digit',
          hour12: true,
        });
        whenBlock = `<p style="margin:0 0 8px"><strong>When:</strong> ${whenText} (IST)</p>`;
      }
    }

    // Only render the inviter's custom message; the standard invite line below
    // is the single source of the "you're invited" sentence (no duplication).
    const messageBlock = message?.trim()
      ? `<p style="margin:0 0 12px">${this.html(message.trim()).replace(/\n/g, '<br>')}</p>`
      : '';

    const template = `
      <div dir="ltr">
        <p>Hello,</p>
        <p><strong>${this.html(inviterName)}</strong> has invited you to a video meeting on InfyMeet.</p>
        ${titleBlock}
        ${whenBlock}
        ${messageBlock}
        <p>📍 Meeting Link: <a href="${this.html(meetingLink)}">Click here to join</a></p>
        <p>
          Regards<br>
          ${this.html(inviterName)}<br>
          Infinity Assurance Solutions Pvt. Ltd.
        </p>
      </div>
    `;

    // Build a calendar event (.ics) so Google / Apple / Outlook auto-add it.
    let icalEvent:
      { method: string; filename: string; content: string } | undefined;
    if (whenSource) {
      const start = new Date(whenSource);
      if (!Number.isNaN(start.getTime())) {
        const durationMinutes =
          Number(dto.durationMinutes) > 0 ? Number(dto.durationMinutes) : 60;
        const ics = this.buildMeetingIcs({
          start,
          durationMinutes,
          summary: title?.trim() || `${inviterName} – Video meeting`,
          description: `${message?.trim() ? message.trim() + '\\n\\n' : ''}Join: ${meetingLink}`,
          location: meetingLink,
          organizerName: inviterName,
          organizerEmail: 'no-reply@infinityassurance.com',
          attendees: [...emails, ...cc],
          uid: this.meetingUid(meetingLink),
          sequence: await this.calendarSequence(meetingLink),
        });
        icalEvent = { method: 'REQUEST', filename: 'invite.ics', content: ics };
      }
    }

    // Single email: all invitees in To, optional CC list (Google-Meet style).
    const emailRes = await this.helperService.sendEmail(
      template,
      { name: 'Guest' },
      emails.join(', '),
      mailSubject,
      cc.length > 0 ? cc.join(', ') : undefined,
      icalEvent,
    );

    // sendEmail hands back the transport error rather than throwing, so a
    // failed send has to be caught here — it used to be reported as success.
    // One message goes to everyone, so when it fails nobody got it.
    if (emailRes !== 'Email sent successfully') {
      console.error('Invite email was not sent');
      const rejectedRaw = (emailRes as { rejected?: unknown } | undefined)
        ?.rejected;
      const rejected = Array.isArray(rejectedRaw)
        ? rejectedRaw.map((r) => String(r).trim().toLowerCase())
        : [];
      const notSent = [...emails, ...cc];
      const failureFor = (address: string) => ({
        message: rejected.includes(address)
          ? 'Address rejected by the mail server'
          : 'Email not sent',
      });
      return {
        statusCode: 502,
        isSuccess: false,
        message:
          notSent.length === 1
            ? `The invite email could not be sent to ${notSent[0]}. Please try again.`
            : `The invite email could not be sent to ${notSent.length} recipients. Please try again.`,
        data: [
          ...emails.map((e) => ({
            type: 'to',
            recipients: [e],
            isSuccess: failureFor(e),
          })),
          ...cc.map((e) => ({
            type: 'cc',
            recipients: [e],
            isSuccess: failureFor(e),
          })),
        ],
      };
    }

    return {
      statusCode: 200,
      isSuccess: true,
      message: dto.scheduleAt
        ? 'Meeting scheduled. Invitations have been sent successfully.'
        : 'Invitations sent successfully.',
      data: [
        { type: 'to', recipients: emails, isSuccess: emailRes },
        ...(cc.length
          ? [{ type: 'cc', recipients: cc, isSuccess: emailRes }]
          : []),
      ],
    };
  }

  /**
   * Build a minimal but valid iCalendar (RFC 5545) event string.
   * Used as a text/calendar (METHOD:REQUEST) part so Gmail, Apple Calendar
   * and Outlook detect the invite and add it to the recipient's calendar.
   */
  /** The room id inside a meeting link, or '' when there isn't one. */
  private roomIdOf(meetingLink?: string): string {
    try {
      return new URL(meetingLink ?? '').searchParams.get('roomId') ?? '';
    } catch {
      return '';
    }
  }

  /**
   * Current calendar SEQUENCE for a meeting.
   *
   * Prefers the value stored on the meeting row so it survives a restart, and
   * falls back to the in-memory counter when the column is not there yet or the
   * link carries no room id.
   */
  private async calendarSequence(
    meetingLink?: string,
    uid?: string,
  ): Promise<number> {
    const roomId = this.roomIdOf(meetingLink);
    if (roomId) {
      const stored = await this.meetingsRepo.currentCalendarSequence(roomId);
      if (stored !== null) return stored;
    }
    return this.meetingSchedulerService.currentSequence(
      uid || this.meetingUid(meetingLink ?? ''),
    );
  }

  /** Advance the SEQUENCE for a meeting and return the new value. */
  private async bumpCalendarSequence(
    meetingLink?: string,
    uid?: string,
  ): Promise<number> {
    const roomId = this.roomIdOf(meetingLink);
    if (roomId) {
      const next = await this.meetingsRepo.nextCalendarSequence(roomId);
      if (next !== null) {
        // Keep the in-memory counter in step so a later fallback cannot hand
        // back a number lower than one already sent.
        this.meetingSchedulerService.setSequence(
          uid || this.meetingUid(meetingLink ?? ''),
          next,
        );
        return next;
      }
    }
    return this.meetingSchedulerService.nextSequence(
      uid || this.meetingUid(meetingLink ?? ''),
    );
  }

  /**
   * A stable calendar UID for a meeting, derived from its room id.
   *
   * Every email about the same meeting must carry the same UID. When the host
   * copy and the invitee copy each generated their own random UID, a host who
   * was also on the invite list received two different events and the calendar
   * showed the meeting twice. Deriving it from the link makes the two copies —
   * and any later reschedule or cancellation — refer to one single event.
   */
  private meetingUid(meetingLink: string): string {
    let roomId = '';
    try {
      roomId = new URL(meetingLink).searchParams.get('roomId') ?? '';
    } catch {
      /* not a parseable URL — fall through to hashing the whole string */
    }
    const key =
      roomId ||
      createHash('sha1')
        .update(meetingLink || 'infymeet')
        .digest('hex')
        .slice(0, 24);
    return `infymeet-${key}@infymeet`;
  }

  private buildMeetingIcs(opts: {
    start: Date;
    durationMinutes: number;
    summary: string;
    description: string;
    location: string;
    organizerName: string;
    organizerEmail: string;
    attendees: string[];
    /** Stable per meeting. Omit only if there is genuinely no meeting to tie to. */
    uid?: string;
    /** Must increase on every update so calendars accept the change. */
    sequence?: number;
    method?: 'REQUEST' | 'CANCEL';
  }): string {
    const toUtc = (d: Date) =>
      d
        .toISOString()
        .replace(/[-:]/g, '')
        .replace(/\.\d{3}Z$/, 'Z');

    // Escape per RFC 5545 (commas, semicolons, backslashes, newlines).
    const esc = (s: string) =>
      (s ?? '')
        .replace(/\\/g, '\\\\')
        .replace(/;/g, '\\;')
        .replace(/,/g, '\\,')
        .replace(/\r?\n/g, '\\n');

    const end = new Date(
      opts.start.getTime() + opts.durationMinutes * 60 * 1000,
    );
    const uid = opts.uid || `${randomUUID()}@infymeet`;
    const method = opts.method ?? 'REQUEST';
    const sequence = Number.isFinite(opts.sequence) ? Number(opts.sequence) : 0;
    const cancelled = method === 'CANCEL';

    const attendeeLines = opts.attendees.map(
      (email) =>
        `ATTENDEE;ROLE=REQ-PARTICIPANT;PARTSTAT=NEEDS-ACTION;RSVP=TRUE;CN=${email}:mailto:${email}`,
    );

    const lines = [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'PRODID:-//InfyMeet//Meeting Invite//EN',
      'CALSCALE:GREGORIAN',
      `METHOD:${method}`,
      'BEGIN:VEVENT',
      `UID:${uid}`,
      `DTSTAMP:${toUtc(new Date())}`,
      `DTSTART:${toUtc(opts.start)}`,
      `DTEND:${toUtc(end)}`,
      `SUMMARY:${esc(opts.summary)}`,
      `DESCRIPTION:${esc(opts.description)}`,
      `LOCATION:${esc(opts.location)}`,
      `URL:${opts.location}`,
      `ORGANIZER;CN=${esc(opts.organizerName)}:mailto:${opts.organizerEmail}`,
      ...attendeeLines,
      `STATUS:${cancelled ? 'CANCELLED' : 'CONFIRMED'}`,
      `SEQUENCE:${sequence}`,
      'TRANSP:OPAQUE',
      // A cancellation carries no alarm — the event is going away.
      ...(cancelled
        ? []
        : [
            'BEGIN:VALARM',
            'TRIGGER:-PT10M',
            'ACTION:DISPLAY',
            'DESCRIPTION:Reminder',
            'END:VALARM',
          ]),
      'END:VEVENT',
      'END:VCALENDAR',
    ];

    // RFC 5545 requires CRLF line endings.
    return lines.join('\r\n');
  }

  @Post('/test-whatsapp')
  async testWhatsapp(@Body() body: TestWhatsappDto) {
    // A test hook that messages any number at the company's expense. Off
    // unless a test server explicitly turns it on.
    if (
      String(process.env.ENABLE_TEST_ENDPOINTS ?? '').toLowerCase() !== 'true'
    ) {
      return { success: false, error: 'Not found' };
    }
    if (!body?.mobile) {
      return {
        success: false,
        error: 'mobile is required',
      };
    }
    try {
      const meetingLink = `https://meetings.infyshield.com/test/${Date.now()}`;

      const response = await this.whatsappService.sendMeetingLink(
        body.mobile,
        meetingLink,
      );

      return {
        success: true,
        mobile: body.mobile,
        meetingLink,
        response,
      };
    } catch (error) {
      const err = error as {
        response?: { data?: unknown };
        message?: string;
      };
      return {
        success: false,
        error: err.response?.data ?? err.message,
      };
    }
  }

  @UseGuards(AgentPortalGuard)
  @Get('customer-info')
  async getCustomerInfoByTicketNo(
    @Query('ticketNo')
    ticketNo: string,

    @Req() req: AgentRequest,
  ) {
    this.agentAuth.assertTicket(req.agentAccess, ticketNo);

    return await this.personInfoService.getCustomerInfoByTicketNo(ticketNo);
  }

  @UseGuards(AgentPortalGuard)
  @Get('assigned-technicians')
  async getAssignedTechniciansByTicketNo(
    @Query('ticketNo')
    ticketNo: string,
    @Req() req: AgentRequest,
  ) {
    this.agentAuth.assertTicket(req.agentAccess, ticketNo);
    return this.personInfoService.getAssignedTechniciansByTicketNo(ticketNo);
  }
  @UseGuards(AgentPortalGuard)
  @Post('video-call-request')
  async createVideoCall(
    @Body()
    payload: {
      ticketNo: string;
      roomId: string;
      callerId: string;
      callerName: string;
      receiverId: string;
      receiverName: string;
      videoCallType: string;
    },
    @Req() req: AgentRequest,
  ) {
    this.agentAuth.assertTicket(req.agentAccess, payload?.ticketNo);
    return this.personInfoService.createVideoCall(payload);
  }
  @Get('user')
  async getUserByEmailOrMobile(
    @Query('email') email?: string,
    @Query('mobile') mobile?: string,
    @Headers('authorization') authorization?: string,
    @Headers() headers: Record<string, string | string[] | undefined> = {},
  ) {
    // Looking someone up by email or mobile is for the portal's server (shared
    // key). Anyone else gets only their own record, from their login token.
    const access = this.agentAuth.access(headers);
    const mayLookUpOthers =
      access?.kind === 'open' || access?.kind === 'server';

    let resolvedEmail = mayLookUpOthers
      ? email?.trim() || undefined
      : undefined;
    let resolvedMobile = mayLookUpOthers
      ? mobile?.trim() || undefined
      : undefined;

    if (!mayLookUpOthers && !authorization?.startsWith('Bearer ')) {
      throw new ForbiddenException('Sign in to see your profile.');
    }

    if (
      !resolvedEmail &&
      !resolvedMobile &&
      authorization?.startsWith('Bearer ')
    ) {
      try {
        const payload = await this.authService.verifyToken(
          authorization.slice(7).trim(),
        );
        const p = payload as Record<string, unknown>;
        resolvedEmail =
          (typeof p.email === 'string' && p.email) ||
          (typeof p.Email === 'string' && p.Email) ||
          undefined;
        resolvedMobile =
          (typeof p.mobile === 'string' && p.mobile) ||
          (typeof p.Mobile === 'string' && p.Mobile) ||
          undefined;
      } catch {
        return {
          status: false,
          data: [],
          message: 'Invalid or expired token.',
        };
      }
    }

    return this.personInfoService.getUserByEmailOrMobile(
      resolvedEmail,
      resolvedMobile,
    );
  }
}
