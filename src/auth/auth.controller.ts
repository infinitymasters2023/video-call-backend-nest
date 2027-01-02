import {
  Body,
  Controller,
  Get,
  Headers,
  Post,
  Query,
  Req,
  Res,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { ConfigService } from '@nestjs/config';
import { AuthService } from './auth.service';
import {
  AvailabilityDto,
  AvatarDto,
  CompleteProfileDto,
  ContactCodeDto,
  ForgotPasswordDto,
  GoogleLoginDto,
  LoginDto,
  logininfoDTO,
  ResetPasswordDto,
  SendOTPEmailMessageDto,
} from './auth.dtos';
import { HelperService } from 'src/helper/helper.service';
import { loginotpservice } from './otp.service';
import { SubscriptionService } from './subscription.service';
import { buildOtpSms, OTP_TEMPLATE_ID } from 'src/helper/sms-templates';
import {
  digitsOnly,
  mobileKey,
  mobileProblem,
  toDialable,
} from './contact.policy';
interface ApiResponse {
  statusCode: number;
  isSuccess: boolean;
  message: string;
  data: any;
}

/** What to tell the user when a mobile OTP is not accepted. */
function otpFailureMessage(
  reason: 'missing' | 'expired' | 'invalid' | 'locked',
): string {
  switch (reason) {
    case 'expired':
      return 'OTP expired. Please request a new one.';
    case 'locked':
      return 'Too many incorrect attempts. Please request a new OTP.';
    case 'invalid':
      return 'Invalid OTP.';
    default:
      return 'OTP not found or expired. Please request a new one.';
  }
}
@Controller('auth')
export class AuthController {
  constructor(
    private readonly authService: AuthService,
    private readonly config: ConfigService,
    private helperService: HelperService,
    private loginotpservice: loginotpservice,
    private readonly subscriptions: SubscriptionService,
  ) {}

  /** The origin the browser actually reached this API on, e.g. https://localhost:5083 */
  private originOf(req: Request): string {
    const xfHost = (req.get('x-forwarded-host') || '').split(',')[0].trim();
    const xfProto = (req.get('x-forwarded-proto') || '').split(',')[0].trim();
    if (
      xfHost &&
      xfHost !== 'localhost' &&
      !xfHost.startsWith('localhost:') &&
      xfHost !== '127.0.0.1' &&
      !xfHost.startsWith('127.0.0.1:')
    ) {
      const proto = xfProto || (req.secure ? 'https' : 'http');
      return `${proto}://${xfHost}`;
    }

    const proto = req.secure ? 'https' : req.protocol || 'http';
    const host = req.get('host') || '';
    const origin = `${proto}://${host}`;

    if (!this.isLoopbackUrl(origin)) return origin;

    const apiPublic = (this.config.get<string>('API_PUBLIC_URL') || '').replace(
      /\/$/,
      '',
    );
    if (apiPublic && !this.isLoopbackUrl(apiPublic)) return apiPublic;

    // Live IIS + a leftover local .env: Host is localhost, but the click came
    // from meetings.infyshield.com.
    if (this.clientIsPublicSite(req)) {
      return 'https://infyvideocallapi.infyshield.com';
    }

    return origin;
  }

  /** The page (frontend) origin that sent the user to sign in, from Referer / Origin. */
  private pageOriginOf(req: Request): string {
    for (const value of [req.get('referer') || '', req.get('origin') || '']) {
      try {
        if (value) return new URL(value).origin;
      } catch {
        /* try the next one */
      }
    }
    return '';
  }

  private isLoopbackUrl(value: string): boolean {
    try {
      const hostname = new URL(value).hostname;
      return hostname === 'localhost' || hostname === '127.0.0.1';
    } catch {
      return false;
    }
  }

  private clientIsPublicSite(req: Request): boolean {
    const publicHosts = [
      'meetings.infyshield.com',
      'infyvideocallapi.infyshield.com',
    ];
    const hostOf = (value: string) => {
      try {
        return new URL(value).hostname;
      } catch {
        return '';
      }
    };
    const originHost = hostOf((req.get('origin') || '').trim());
    if (publicHosts.includes(originHost)) return true;
    const refererHost = hostOf(req.get('referer') || '');
    return publicHosts.includes(refererHost);
  }

  private frontendBase(req: Request, oauthRedirectUri?: string): string {
    const configured = (
      this.config.get<string>('FRONTEND_URL') || 'http://localhost:3000'
    ).replace(/\/$/, '');
    if (!this.isLoopbackUrl(configured)) return configured;
    if (
      this.clientIsPublicSite(req) ||
      (oauthRedirectUri && !this.isLoopbackUrl(oauthRedirectUri))
    ) {
      return 'https://meetings.infyshield.com';
    }
    return configured;
  }

  /** IIS ARR rewrites 302 Location headers; send the browser in the page instead. */
  private sendBrowserTo(res: Response, url: string) {
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    return res
      .status(200)
      .send(
        `<!DOCTYPE html><html><head><meta charset="utf-8"><title>Redirecting</title></head><body><script>location.replace(${JSON.stringify(url)})</script></body></html>`,
      );
  }

  @Get('google/config')
  getGoogleConfig(@Req() req: Request) {
    return this.authService.getPublicGoogleConfig(this.originOf(req));
  }

  @Get('google')
  googleAuth(
    @Query('next') next: string,
    @Query('nonce') nonce: string,
    @Req() req: Request,
    @Res() res: Response,
  ) {
    // `next` rides along in OAuth state so a shared meeting link survives the
    // detour through Google and the user lands back where they started.
    const googleUrl = this.authService.getGoogleAuthUrl(
      next,
      this.originOf(req),
      this.pageOriginOf(req),
      nonce,
    );

    // Do not 302. IIS ARR rewrites Location https://accounts.google.com/...
    // into /o/oauth2/v2/auth on this host, which Nest then 404s.
    const wantsJson = String(req.headers.accept || '').includes(
      'application/json',
    );
    if (wantsJson) {
      return res.json({ url: googleUrl });
    }

    return this.sendBrowserTo(res, googleUrl);
  }

  @Get('google/callback')
  async googleCallback(
    @Query('code') code: string,
    @Query('error') error: string,
    @Query('state') state: string,
    @Req() req: Request,
    @Res() res: Response,
  ) {
    const {
      next,
      redirectUri,
      nonce,
      frontend: startedOn,
    } = this.authService.decodeOAuthState(state);
    // Return to the address the user started on (localhost or the LAN address).
    const frontend = startedOn || this.frontendBase(req, redirectUri);

    if (error || !code) {
      return this.sendBrowserTo(
        res,
        `${frontend}/login/?error=google_auth_failed`,
      );
    }

    try {
      const { access_token, user } = await this.authService.loginWithGoogleCode(
        code,
        redirectUri || `${this.originOf(req)}/auth/google/callback`,
      );
      const params = new URLSearchParams({ token: access_token });
      if (user.email) params.set('email', user.email);
      if (user.name) params.set('name', user.name);
      if (user.picture) params.set('picture', user.picture);
      if (user.userId) params.set('userId', String(user.userId));
      if (next) params.set('next', next);
      if (nonce) params.set('nonce', nonce);
      // After '#', not '?': browsers never send the fragment to a server, so
      // the token stays out of IIS logs and Referer headers.
      return this.sendBrowserTo(
        res,
        `${frontend}/auth/google-success/#${params.toString()}`,
      );
    } catch (err) {
      console.error('Google callback failed', err);
      // Google itself succeeded but we could not reach the database to find or
      // create the account. Say so, instead of blaming Google.
      const e = err as { name?: string; code?: string };
      const dbDown =
        e?.name === 'ConnectionError' ||
        [
          'ETIMEOUT',
          'ESOCKET',
          'ECONNCLOSED',
          'ECONNREFUSED',
          'ENOTOPEN',
        ].includes(e?.code ?? '');
      // A secret that is missing or that Google rejects is a server setup
      // problem, not something the user can fix by trying again.
      const text = String((err as Error)?.message ?? '');
      const notConfigured =
        /invalid_client|unauthorized_client|GOOGLE_CLIENT_(ID|SECRET)/.test(text);
      const reason = dbDown
        ? 'server_unavailable'
        : notConfigured
          ? 'google_not_configured'
          : 'google_auth_failed';
      return this.sendBrowserTo(res, `${frontend}/login/?error=${reason}`);
    }
  }

  /** Email + password sign-in against dbo.infymeet_users. */
  @Post('login')
  async login(@Body() dto: LoginDto): Promise<ApiResponse> {
    const result = await this.authService.loginWithPassword(
      dto.email ?? '',
      dto.password ?? '',
    );

    if (!result) {
      return {
        statusCode: 401,
        isSuccess: false,
        message: 'That email and password do not match an account.',
        data: null,
      };
    }

    return {
      statusCode: 200,
      isSuccess: true,
      message: 'Logged in successfully',
      data: {
        ...this.authService.publicUser(result.record),
        accessToken: result.access_token,
      },
    };
  }

  /** Is this email / mobile free to register? Drives the form's live feedback. */
  @Post('check-availability')
  async checkAvailability(@Body() dto: AvailabilityDto): Promise<ApiResponse> {
    const result = await this.authService.checkAvailability(
      dto.email ?? '',
      dto.mobile ?? '',
    );
    return {
      statusCode: 200,
      isSuccess: result.isSuccess,
      message: result.message,
      data: result.data,
    };
  }

  /**
   * Send a signup verification code to one channel.
   *
   * Signup needs both an email and a mobile proven, so this is called once per
   * channel and each is verified independently.
   */
  @Post('signup/send-code')
  async sendContactCode(@Body() dto: ContactCodeDto): Promise<ApiResponse> {
    const channel = dto.channel === 'email' ? 'email' : 'mobile';
    const result = await this.authService.sendContactCode(
      channel,
      dto.email ?? '',
      dto.mobile ?? '',
    );
    return {
      statusCode: result.isSuccess ? 200 : 400,
      isSuccess: result.isSuccess,
      message: result.message,
      data: result.data,
    };
  }

  /** Check one channel's code and mark that contact proven. */
  @Post('signup/verify-code')
  verifyContactCode(@Body() dto: ContactCodeDto): ApiResponse {
    const channel = dto.channel === 'email' ? 'email' : 'mobile';
    const result = this.authService.verifyContactCode(
      channel,
      dto.email ?? '',
      dto.mobile ?? '',
      dto.code ?? '',
    );
    return {
      statusCode: result.isSuccess ? 200 : 400,
      isSuccess: result.isSuccess,
      message: result.message,
      data: result.data,
    };
  }

  /**
   * Step one of a password reset: text a code to the number on the account.
   *
   * The destination is never taken from the request — only the email is — so a
   * reset code always goes to the phone already registered for that account.
   */
  @Post('forgot-password')
  async forgotPassword(@Body() dto: ForgotPasswordDto): Promise<ApiResponse> {
    const result = await this.authService.requestPasswordReset(dto.email ?? '');
    return {
      statusCode: result.isSuccess ? 200 : 400,
      isSuccess: result.isSuccess,
      message: result.message,
      data: result.data,
    };
  }

  /** Step two: verify the code and store the new password. */
  @Post('reset-password')
  async resetPassword(@Body() dto: ResetPasswordDto): Promise<ApiResponse> {
    const result = await this.authService.resetPassword(
      dto.email ?? '',
      dto.otp ?? '',
      dto.newPassword ?? '',
    );
    return {
      statusCode: result.isSuccess ? 200 : 400,
      isSuccess: result.isSuccess,
      message: result.message,
      data: result.data,
    };
  }

  /**
   * Finish a Google sign-up by attaching a verified mobile number.
   *
   * Google hands us a name and an email; this collects the one detail it cannot
   * and marks the account complete, so the same email walks straight in next
   * time. Requires the bearer token issued by the Google callback.
   */
  @Post('complete-profile')
  async completeProfile(
    @Body() dto: CompleteProfileDto,
    @Headers('authorization') authorization?: string,
  ): Promise<ApiResponse> {
    const token = (authorization ?? '').replace(/^Bearer\s+/i, '').trim();
    const record = token ? await this.authService.resolveToken(token) : null;

    if (!record) {
      return {
        statusCode: 401,
        isSuccess: false,
        message: 'Not signed in',
        data: null,
      };
    }

    /*
     * Store the number the way the email signup does — country code and all.
     *
     * This kept only the last ten digits, so every account created through
     * Google landed in the table without a country code while the email path
     * stored a full international number. It also hard-coded ten digits, which
     * is wrong for the UAE at nine and Singapore at eight, so those could not
     * finish signing up at all. The shared policy decides now, as it already
     * does for the other path.
     *
     * Lookups are unaffected: findByMobile and findConflicts compare on the
     * last ten digits, so rows written either way still resolve.
     */
    const mobile = digitsOnly(dto.mobile ?? '');
    const badMobile = mobileProblem(mobile);
    if (badMobile) {
      return {
        statusCode: 400,
        isSuccess: false,
        message: badMobile,
        data: null,
      };
    }

    const gate = this.consumeSignupOtp(mobile, dto.otp);
    if (gate) return gate;

    const session = await this.authService.completeProfile(
      Number(record.UserID),
      mobile,
    );
    if (!session) {
      return {
        statusCode: 500,
        isSuccess: false,
        message: 'Could not save your mobile number. Please try again.',
        data: null,
      };
    }

    return {
      statusCode: 200,
      isSuccess: true,
      message: 'Profile completed',
      data: {
        ...this.authService.publicUser(session.record),
        accessToken: session.access_token,
      },
    };
  }

  /**
   * The signed-in user plus their plan and meeting quota.
   *
   * Backs the profile page. Usage counts are not live yet — the response says
   * so via `usage.usageTracked` so the page can be honest about it.
   */
  @Get('profile')
  async profile(
    @Headers('authorization') authorization?: string,
  ): Promise<ApiResponse> {
    const token = (authorization ?? '').replace(/^Bearer\s+/i, '').trim();
    const record = token ? await this.authService.resolveToken(token) : null;

    if (!record) {
      return {
        statusCode: 401,
        isSuccess: false,
        message: 'Not signed in',
        data: null,
      };
    }

    const usage = await this.subscriptions.getUsage(Number(record.UserID));

    return {
      statusCode: 200,
      isSuccess: true,
      message: 'OK',
      data: {
        user: this.authService.publicUser(record),
        usage,
        plans: this.subscriptions.listPlans(),
      },
    };
  }

  /**
   * Upload or remove the signed-in user's profile photo.
   *
   * Send `image` as a data URL to set one, or null to go back to the initial.
   */
  @Post('avatar')
  async setAvatar(
    @Body() dto: AvatarDto,
    @Headers('authorization') authorization?: string,
  ): Promise<ApiResponse> {
    const token = (authorization ?? '').replace(/^Bearer\s+/i, '').trim();
    const record = token ? await this.authService.resolveToken(token) : null;

    if (!record) {
      return {
        statusCode: 401,
        isSuccess: false,
        message: 'Not signed in',
        data: null,
      };
    }

    const image =
      typeof dto.image === 'string' && dto.image.trim()
        ? dto.image.trim()
        : null;
    const result = await this.authService.setAvatar(
      Number(record.UserID),
      image,
    );

    return {
      statusCode: result.isSuccess ? 200 : 400,
      isSuccess: result.isSuccess,
      message: result.message,
      data: result.record ? this.authService.publicUser(result.record) : null,
    };
  }

  /**
   * Is this device still the one signed in? Asked regularly by open pages, so
   * it returns only the state: `ok`, `elsewhere` (a newer sign-in) or `out`.
   */
  @Get('session')
  async session(
    @Headers('authorization') authorization?: string,
  ): Promise<ApiResponse> {
    const token = (authorization ?? '').replace(/^Bearer\s+/i, '').trim();
    const { record, elsewhere } = await this.authService.checkToken(token);
    return {
      statusCode: 200,
      isSuccess: true,
      message: 'OK',
      data: { state: record ? 'ok' : elsewhere ? 'elsewhere' : 'out' },
    };
  }

  /** Who the bearer token belongs to. The frontend guard calls this on load. */
  @Get('me')
  async me(
    @Headers('authorization') authorization?: string,
  ): Promise<ApiResponse> {
    const token = (authorization ?? '').replace(/^Bearer\s+/i, '').trim();
    const record = token ? await this.authService.resolveToken(token) : null;

    if (!record) {
      return {
        statusCode: 401,
        isSuccess: false,
        message: 'Not signed in',
        data: null,
      };
    }

    return {
      statusCode: 200,
      isSuccess: true,
      message: 'OK',
      data: this.authService.publicUser(record),
    };
  }
  /**
   * Register an email + password account.
   *
   * Despite the name this no longer links Google accounts: a `googleId` in the
   * body is ignored, because trusting it let anyone claim any account by email.
   * Google sign-in goes through /auth/google → /auth/google/callback only.
   */
  @Post('google-login')
  async googleLogin(@Body() dto: GoogleLoginDto): Promise<ApiResponse> {
    // The single mobile OTP that used to gate this is gone: createAccount now
    // requires BOTH the email and the mobile to have been separately verified
    // through /auth/signup/verify-code, which is a strictly stronger check.
    const result = await this.authService.createAccount(dto);
    return {
      statusCode: result.isSuccess ? 200 : 400,
      isSuccess: result.isSuccess,
      message: result.message,
      data: result.data,
    };
  }

  /** Returns an error response when the OTP is missing, wrong or expired. */
  private consumeSignupOtp(mobile?: string, otp?: string): ApiResponse | null {
    // The last ten digits at both ends, so it no longer matters whether the
    // caller sent a national number or a full international one.
    const otpKey = mobileKey(mobile ?? '');
    const supplied = String(otp ?? '').trim();

    if (!otpKey || !supplied) {
      return {
        statusCode: 400,
        isSuccess: false,
        message: 'Please verify your mobile number with the OTP first.',
        data: null,
      };
    }

    const check = this.loginotpservice.check(otpKey, supplied);
    if (!check.ok) {
      return {
        statusCode: 400,
        isSuccess: false,
        message: otpFailureMessage(check.reason),
        data: null,
      };
    }
    return null;
  }

  @Post('newsend-email-txtmsg')
  async sendEmailTxtnewMsg(
    @Body() sendEmailDto: SendOTPEmailMessageDto,
  ): Promise<ApiResponse> {
    const mobile = String(sendEmailDto.mobile ?? '').trim();
    if (digitsOnly(mobile).length < 8) {
      return {
        statusCode: 400,
        isSuccess: false,
        message: 'Please enter a valid mobile number.',
        data: null,
      };
    }

    // Each code allows only a few guesses, so the number of codes a phone can
    // be sent is what bounds guessing overall (and the SMS bill).
    const wait = this.loginotpservice.resendWaitSeconds(mobileKey(mobile));
    if (wait > 0) {
      return {
        statusCode: 429,
        isSuccess: false,
        message: `A code was sent recently. Please wait ${wait}s before requesting another.`,
        data: { retryAfter: wait },
      };
    }

    const otp = this.helperService.generateRandomNumber();
    const otpStr = otp.toString();
    const lastSixDigits = await this.helperService.getLastSixDigits(otpStr);
    const expiresAt = new Date(Date.now() + 5 * 60 * 1000); // Expires in 5 minutes
    // Stored under the last ten digits so the verify step matches whichever
    // format it is given, and handed to the gateway in the form it expects.
    // (The code used to be written to the console here; it is not logged.)
    this.loginotpservice.storeOtp(mobileKey(mobile), otpStr, expiresAt);

    // Same wording as before, now from the shared builder so the body and the
    // DLT template id can never drift apart.
    await this.helperService.sendSms(
      toDialable(mobile),
      buildOtpSms(lastSixDigits),
      OTP_TEMPLATE_ID,
    );

    return {
      statusCode: 200,
      isSuccess: true,
      message: 'OTP sent successfully',
      data: null,
    };
  }
  @Post('newloginhotcustomerpboth')
  async newlog(
    @Body() newcustomerlogininfoDTO: logininfoDTO,
  ): Promise<ApiResponse> {
    try {
      const { otp, mobile } = newcustomerlogininfoDTO;
      // The same key the code was stored under.
      const otpKey = mobileKey(mobile ?? '');

      // Wrong guesses count against the code and destroy it at the limit, so
      // it can no longer be brute-forced within its lifetime.
      const check = this.loginotpservice.check(otpKey, otp);
      if (!check.ok) {
        return {
          statusCode: 400,
          isSuccess: false,
          message: otpFailureMessage(check.reason),
          data: null,
        };
      }

      // The OTP is good; now the mobile has to belong to a real account.
      // This path only signs existing users in — creating one here would need
      // an email, and the table's UNIQUE(Email) allows just a single NULL.
      const session = await this.authService.loginWithMobile(otpKey);
      const mid: number = Math.floor(Math.random() * 900) + 100;

      if (!session) {
        return {
          statusCode: 200,
          isSuccess: false,
          message:
            'That mobile number is not registered. Please sign up with Google first.',
          data: { mobile: otpKey, mid },
        };
      }

      return {
        statusCode: 200,
        isSuccess: true,
        message: 'Logged in successfully',
        data: {
          ...this.authService.publicUser(session.record),
          mid,
          accessToken: session.access_token,
        },
      };
    } catch (error) {
      console.error('Error in login:', error);
      return {
        statusCode: 500,
        isSuccess: false,
        message: 'Internal server error',
        data: null,
      };
    }
  }
}
