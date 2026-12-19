import * as sql from 'mssql';
import { ConfigService } from '@nestjs/config';
import { requireSetting } from 'src/config/secrets';

/**
 * Connection settings come from the environment only. There are no fallback
 * credentials: a server without its env file now fails at startup with the
 * missing key named, instead of silently using values that were in git.
 */
export const getDbConfig = (
    configService: ConfigService,
): sql.config => ({
    user: requireSetting(configService, 'DB_USER'),

    password: requireSetting(configService, 'DB_PASS'),

    database: requireSetting(configService, 'DB_NAME'),

    server: requireSetting(configService, 'DB_HOST'),

    options: {
        encrypt: false,
        trustServerCertificate: true,
    },

    port: Number(
        configService.get<number>('DB_PORT') || 1433,
    ),

    requestTimeout: 600000,
});
