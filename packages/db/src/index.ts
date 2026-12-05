// Public API of @repo/db, used by api-gateway and ai-worker.
export { createDb } from "./client.js";
export type { CreateDbOptions, Database } from "./client.js";
export { toJobEvent, toJobEventRow } from "./events.js";
export { MIGRATIONS_FOLDER, migrateDatabase } from "./migrate.js";
export { findSimilarQueries } from "./query-cache.js";
export type { FindSimilarOptions, SimilarQuery } from "./query-cache.js";
export * as schema from "./schema/index.js";
// Tables and row types are also exported directly: import { jobs, type Job } from "@repo/db"
export * from "./schema/index.js";
