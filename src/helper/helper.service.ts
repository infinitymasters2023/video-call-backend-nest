/* eslint-disable prettier/prettier */
/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-member-access */
import { Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createTransport, type Transporter } from 'nodemailer';
import * as handlebars from 'handlebars';
import axios, { AxiosResponse } from 'axios';
import { randomInt } from 'crypto';
import { IMessageSetOptions } from 'node-imap';
import { optionalSetting } from 'src/config/secrets';

type EmailSendFailure = {
    message: string;
    code?: string;
    command?: string;
    responseCode?: number;
    rejected?: string[];
};

@Injectable()
export class HelperService implements OnApplicationBootstrap {
    private readonly logger = new Logger(HelperService.name);
    private transporter: Transporter;
    /** SMS gateway access key (SMS_ACCESS_KEY). */
    private readonly smsAccessKey: string;
    /** Address mail is sent from (SMTP_FROM, else SMTP_USER). */
    private readonly mailFrom: string;

    constructor(config: ConfigService) {
        // Credentials come from the environment; they used to be literals here.
        const smtpUser = optionalSetting(config, 'SMTP_USER', 'sending email');
        const smtpPass = optionalSetting(config, 'SMTP_PASS', 'sending email');
        this.mailFrom = config.get<string>('SMTP_FROM')?.trim() || smtpUser;
        this.smsAccessKey = optionalSetting(config, 'SMS_ACCESS_KEY', 'sending SMS');

        // SMTP_HOST / SMTP_PORT are optional. Without them the named service is
        // used (Gmail = smtp.gmail.com:465). Setting SMTP_PORT=587 helps on
        // servers whose firewall blocks 465.
        const smtpHost = config.get<string>('SMTP_HOST')?.trim();
        const smtpPort = Number(config.get<string>('SMTP_PORT')?.trim() || 0);
        const auth = { user: smtpUser, pass: smtpPass };
        // Fail in seconds, not minutes: nodemailer's defaults wait 2 minutes to
        // connect (and 10 on a stalled socket), so a blocked mail port left every
        // send — and the screen waiting on it — hanging that long.
        const timeouts = { connectionTimeout: 15000, greetingTimeout: 10000, socketTimeout: 20000 };
        this.transporter =
            smtpHost || smtpPort
                ? createTransport({
                      host: smtpHost || 'smtp.gmail.com',
                      port: smtpPort || 465,
                      secure: (smtpPort || 465) === 465,
                      requireTLS: (smtpPort || 465) !== 465,
                      auth,
                      ...timeouts,
                  })
                : createTransport({
                      service: config.get<string>('SMTP_SERVICE')?.trim() || 'Gmail',
                      auth,
                      ...timeouts,
                  });
    }
    /**
     * Say at startup whether email and SMS can actually work here.
     *
     * Otherwise a server with a missing or wrong SMTP login only finds out when
     * someone tries to sign up and gets "We could not email that address".
     * Runs in the background, so it never delays or stops startup.
     */
    /** HelperService is provided in more than one module; check once per process. */
    private static startupChecked = false;

    onApplicationBootstrap(): void {
        if (HelperService.startupChecked) return;
        HelperService.startupChecked = true;

        if (!this.smsAccessKey) {
            this.logger.error('SMS: NOT READY — SMS_ACCESS_KEY is not set, so mobile OTPs will not be sent.');
        } else {
            this.logger.log('SMS: access key present.');
        }

        void this.transporter
            .verify()
            .then(() => this.logger.log(`Email: READY (logged in as ${this.mailFrom || 'unknown'}).`))
            .catch((err: { code?: string; responseCode?: number; message?: string }) => {
                this.logger.error(
                    `Email: NOT READY — ${err?.code ?? ''} ${err?.responseCode ?? ''} ${err?.message ?? 'unknown error'}`.trim() +
                    '. Check SMTP_USER / SMTP_PASS in this server\'s .env (and .env.production, which wins over .env).',
                );
            });
    }

    /*======== Message Service ============*/
    getAvailableLanguages(): string[] {
        return ['en'];
    }

    getLanguage(): string {
        return 'en';
    }



    setMessage(
        // eslint-disable-next-line @typescript-eslint/no-unused-vars
        lang: string,
        // eslint-disable-next-line @typescript-eslint/no-unused-vars
        key: string,
        // eslint-disable-next-line @typescript-eslint/no-unused-vars
        options?: IMessageSetOptions
    ): string {
        return 'en';
    }




    /*============= Date Services =============*/


    /*===== Send Email Service ========*/
    async sendEmail(
        template: string,
        data: any,
        to: string,
        subject: string,
        cc?: string | string[],
        icalEvent?: { method?: string; filename?: string; content: string },
    ): Promise<string | EmailSendFailure | undefined> {
        const compiledTemplate = handlebars.compile(template)(data);
        const mailOptions: {
            from: string;
            to: string;
            subject: string;
            html: string;
            cc?: string | string[];
            icalEvent?: { method?: string; filename?: string; content: string };
        } = {
            from: this.mailFrom,
            to,
            subject,
            html: compiledTemplate,
        };
        if (cc && (Array.isArray(cc) ? cc.length > 0 : cc.trim() !== '')) {
            mailOptions.cc = cc;
        }
        if (icalEvent && icalEvent.content) {
            // nodemailer adds this as a text/calendar part so Gmail / Apple Mail
            // / Outlook detect it as a calendar invite and auto-add the event.
            mailOptions.icalEvent = {
                method: icalEvent.method || 'REQUEST',
                filename: icalEvent.filename || 'invite.ics',
                content: icalEvent.content,
            };
        }
        try {
            const response = (await this.transporter.sendMail(mailOptions)) as {
                messageId?: string;
            };
            if (response.messageId) {
                return 'Email sent successfully';
            }
        } catch (error) {
            const smtpError = error as {
                code?: unknown;
                command?: unknown;
                responseCode?: unknown;
                message?: unknown;
            };
            const safeDetails = {
                code:
                    typeof smtpError.code === 'string'
                        ? smtpError.code
                        : undefined,
                command:
                    typeof smtpError.command === 'string'
                        ? smtpError.command
                        : undefined,
                responseCode:
                    typeof smtpError.responseCode === 'number'
                        ? smtpError.responseCode
                        : undefined,
                message:
                    typeof smtpError.message === 'string'
                        ? smtpError.message
                        : 'Unknown SMTP error',
            };
            this.logger.error(
                `SMTP send failed: ${JSON.stringify(safeDetails)}`,
            );
            return {
                message:
                    error instanceof Error
                        ? error.message
                        : 'Unknown SMTP error',
                code:
                    typeof smtpError.code === 'string'
                        ? smtpError.code
                        : undefined,
                command:
                    typeof smtpError.command === 'string'
                        ? smtpError.command
                        : undefined,
                responseCode:
                    typeof smtpError.responseCode === 'number'
                        ? smtpError.responseCode
                        : undefined,
                rejected:
                    Array.isArray((error as { rejected?: unknown }).rejected)
                        ? (
                              (error as { rejected: unknown[] }).rejected
                          ).map((recipient) => String(recipient))
                        : undefined,
            };
        }
    }

    /** A 6-digit one-time code from the OS's secure random source. */
    generateRandomNumber(): number {
        return randomInt(100000, 1000000);
    }

    /**
     * Send an SMS and report what the gateway actually said.
     *
     * A 200 from the push endpoint only means the request was accepted — the
     * body still carries the verdict, and a DLT template mismatch shows up
     * there rather than as an HTTP error. Callers that need to know whether the
     * message really went out should use this instead of `sendSms`.
     */
    async sendSmsChecked(
        number: string,
        message: string,
        contentTemplateId: string,
    ): Promise<{ ok: boolean; detail: string }> {
        const response = await axios.get('https://api.mobilnxt.in/api/push', {
            params: {
                accesskey: this.smsAccessKey,
                to: number,
                text: message,
                from: 'ISHILD',
                tid: contentTemplateId,
            },
            timeout: 15000,
        });

        const detail =
            typeof response.data === 'string'
                ? response.data
                : JSON.stringify(response.data ?? '');

        console.log('SMS API response:', detail);

        if (response.status !== 200) {
            return { ok: false, detail: `HTTP ${response.status}: ${detail}` };
        }

        // Heuristic only — the exact success payload this gateway returns is not
        // documented here, so a suspected rejection is surfaced for the caller
        // to log rather than treated as authoritative. Never widen this into a
        // hard failure without confirming the real response format first.
        const suspected =
            /(error|invalid|failed|failure|reject(ed)?|insufficient|blocked)/i.test(
                detail,
            ) &&
            !/(error|failure)\s*[:=]\s*(null|none|0|false)/i.test(detail);

        if (suspected) {
            console.error(
                'SMS accepted by HTTP but the gateway response looks like a rejection:',
                detail,
            );
        }

        return { ok: !suspected, detail };
    }

    async sendSms(
        number: string,
        message: string,
        contentTemplateId: string,
    ): Promise<string> {
        const response: AxiosResponse<unknown> = await axios.get(
            'https://api.mobilnxt.in/api/push',
            {
            params: {
                accesskey: this.smsAccessKey,
                to: number,
                text: message,
                from: 'ISHILD',
                tid: contentTemplateId,
            },
            timeout: 15000,
            },
        );
        console.log('SMS API response:', response.data);

        if (response.status === 200) {
            return 'SMS sent successfully';
        }
        throw new Error('Failed to send SMS');
    }


    textEmailOrMobiles(data: string[]): Promise<{
        emails: string[];
        mobiles: string[];
    }> {

        const result: {
            emails: string[];
            mobiles: string[];
        } = {
            emails: [],
            mobiles: [],
        };

        const emailRegex =
            /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

        const mobileRegex =
            /^\d{10}$/;

        data.forEach((item: string) => {

            if (emailRegex.test(item)) {

                result.emails.push(item);

            } else if (mobileRegex.test(item)) {

                result.mobiles.push(item);
            }
        });

        return Promise.resolve(result);
    }


    getLastSixDigits(inputString: string): Promise<string> {
        if (inputString.length <= 6) {
            return Promise.resolve(inputString); // Return the entire input if it has 6 or fewer characters
        } else {
            return Promise.resolve(inputString.substring(inputString.length - 6)); // Return the last six characters
        }
    }

}
