import { createDb } from "@repo/db";
import type { DynamicModule, OnApplicationShutdown } from "@nestjs/common";
import { Global, Inject, Logger, Module } from "@nestjs/common";

type DbConnection = ReturnType<typeof createDb>;

/**
 * Injection tokens. `Database` is a TypeScript type, which doesn't exist at
 * runtime, so Nest can't use it as a key. A Symbol is a unique runtime key:
 * inject with `@Inject(DB) private readonly db: Database`.
 */
export const DB = Symbol("DB");
const DB_CONNECTION = Symbol("DB_CONNECTION");

/**
 * Owns the single Postgres pool for this process.
 *
 * @Global(): its exports (DB) are injectable in every module without
 * importing DatabaseModule each time. Use it sparingly, for true
 * infrastructure such as the database or config.
 */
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
          // A FACTORY provider: Nest calls it once (providers are singletons)
          // and awaits it before the app starts.
          provide: DB_CONNECTION,
          useFactory: async (): Promise<DbConnection> => {
            const connection = createDb(databaseUrl);
            // pg.Pool connects lazily. Ping now, so a wrong DATABASE_URL or
            // a stopped WSL Postgres fails at startup, not on the first request.
            await connection.pool.query("SELECT 1");
            return connection;
          },
        },
        {
          // Derived provider: services only ever see the Drizzle client.
          provide: DB,
          useFactory: (connection: DbConnection) => connection.db,
          inject: [DB_CONNECTION],
        },
      ],
      exports: [DB],
    };
  }

  // Lifecycle hook, called on Ctrl+C because main.ts enables shutdown hooks.
  async onApplicationShutdown(signal?: string): Promise<void> {
    await this.connection.pool.end();
    this.logger.log(`Postgres pool closed (${signal ?? "shutdown"})`);
  }
}
