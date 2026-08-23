import { Module, Global } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { drizzle, NodePgDatabase } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import * as schema from './schema';

export const DATABASE_CONNECTION = 'DATABASE_CONNECTION';
export const DRIZZLE_DB = 'DRIZZLE_DB';

@Global()
@Module({
  providers: [
    {
      provide: DATABASE_CONNECTION,
      useFactory: (configService: ConfigService) => {
        const databaseUrl = configService.get<string>('database.url');
        const poolSize = configService.get<number>('database.poolSize', 10);

        const pool = new Pool({
          connectionString: databaseUrl,
          max: poolSize,
        });

        return drizzle(pool, { schema }) as NodePgDatabase<typeof schema>;
      },
      inject: [ConfigService],
    },
    {
      // Alias so both @Inject(DATABASE_CONNECTION) and @Inject('DRIZZLE_DB') resolve
      // to the same underlying Drizzle instance (no duplicate pool).
      provide: DRIZZLE_DB,
      useFactory: (connection: NodePgDatabase<typeof schema>) => connection,
      inject: [DATABASE_CONNECTION],
    },
  ],
  exports: [DATABASE_CONNECTION, DRIZZLE_DB],
})
export class DatabaseModule {}
