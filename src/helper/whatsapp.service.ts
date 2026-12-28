import { Injectable } from '@nestjs/common';
import { HttpService } from '@nestjs/axios';
import { firstValueFrom } from 'rxjs';
import { ConfigService } from '@nestjs/config';
import { optionalSetting } from 'src/config/secrets';

@Injectable()
export class WhatsappService {
    /** AiSensy project API key (WHATSAPP_API_KEY); it used to be a literal here. */
    private readonly apiKey: string;

    constructor(
        private readonly httpService: HttpService,
        config: ConfigService,
    ) {
        this.apiKey = optionalSetting(config, 'WHATSAPP_API_KEY', 'sending WhatsApp messages');
    }

    async sendMeetingLink(
        mobile: string,
        meetingLink: string,
    ) {
        try {
            const apiKey = this.apiKey;
            const projectId = '671f5ab71e0f320bf9a1aae3';


            // Remove spaces, +, -, et
            mobile = mobile.replace(/\D/g, '');

            // Convert 10 digit mobile to 91XXXXXXXXXX
            if (mobile.length === 10) {
                mobile = `91${mobile}`;
            }

            const payload = {
                name: 'Infinity Customer Care',

                phone_number: mobile,

                campaign_name: 'video_call_invitation',

                template_params: [
                    meetingLink,
                ],

                attributes: {
                    country: 'India',
                },

                default_country_code: '91',
            };

            const url =
                `https://apis.aisensy.com/project-apis/v1/project/${projectId}/campaign/api/send`;

            console.log('==============================');
            console.log('WhatsApp URL =>', url);
            console.log(
                'WhatsApp Payload =>',
                JSON.stringify(payload, null, 2),
            );
            console.log('==============================');

            const response = await firstValueFrom(
                this.httpService.post(
                    url,
                    payload,
                    {
                        headers: {
                            'Content-Type': 'application/json',
                            Accept: 'application/json',
                            'X-AiSensy-Project-API-Pwd': apiKey,
                        },
                        timeout: 15000,
                    },
                ),
            );

            console.log(
                'WhatsApp Success =>',
                JSON.stringify(response.data, null, 2),
            );

            return response.data;


        } catch (error: any) {
            console.error(
                'WhatsApp Error =>',
                JSON.stringify(
                    error?.response?.data ||
                    error?.message ||
                    error,
                    null,
                    2,
                ),
            );


            throw error;


        }
    }


}
