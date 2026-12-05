import { createDb } from "@repo/db";
import type { DynamicModule, OnApplicationShutdown } from "@nestjs/common";
import { Global, Inject, Logger, Module } from "@nestjs/common";

type DbConnection = ReturnType<typeof createDb>;

// symbol tokens because `Database` is only a type and doesn't exist at runtime
export const DB = Symbol("DB");
const DB_CONNECTION = Symbol("DB_CONNECTION");

@Global()
@Module({})
export class DatabaseModule implements OnApplicationShutdown {
  private readonly logger = new Logger(DatabaseModule.name);

  constructor(@Inject(DB_CONNECTION) private readonly connection: DbConnection) {}

  static forRoot(databaseUrl: string): DynamicModule {
    return {
      module: DatabaseModule,
      providers: [
        {
          provide: DB_CONNECTION,
          useFactory: async (): Promise<DbConnection> => {
            const connection = createDb(databaseUrl);
            // pg.Pool is lazy; ping so a bad DATABASE_URL fails at startup
            await connection.pool.query("SELECT 1");
            return connection;
          },
        },
        {
          provide: DB,
          useFactory: (connection: DbConnection) => connection.db,
          inject: [DB_CONNECTION],
        },
      ],
      exports: [DB],
    };
  }

  async onApplicationShutdown(signal?: string): Promise<void> {
    await this.connection.pool.end();
    this.logger.log(`Postgres pool closed (${signal ?? "shutdown"})`);
  }
}
