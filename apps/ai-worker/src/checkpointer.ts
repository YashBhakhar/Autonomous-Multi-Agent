/**
 * Phase 7.6: LangGraph's Postgres checkpointer.
 *
 * After every node of the research graph, LangGraph saves the WHOLE graph
 * state (notes, drafts, reviews, loop counter) plus which node runs next,
 * keyed by a thread id. We use the job id. A run that crashes mid-way is
 * resumed with `graph.invoke(null, { configurable: { thread_id } })`.
 *
 * Its tables live in their OWN Postgres schema, `langgraph`, not in our
 * Drizzle-managed `public` schema: LangGraph creates and migrates them itself
 * (setup()), and keeping them apart means drizzle-kit never sees them and our
 * migrations never touch them.
 *   langgraph.checkpoints        one row per saved state (per node)
 *   langgraph.checkpoint_blobs   the channel values (state keys), per version
 *   langgraph.checkpoint_writes  a node's pending writes (output not yet merged)
 *   langgraph.checkpoint_migrations  which of its own migrations ran
 */
import { PostgresSaver } from "@langchain/langgraph-checkpoint-postgres";

/** node-postgres's Pool, as PostgresSaver types it (ai-worker doesn't import pg itself). */
type Pool = ConstructorParameters<typeof PostgresSaver>[0];

export const CHECKPOINT_SCHEMA = "langgraph";

/**
 * Creates the checkpointer on OUR pool (no second pool, so WORKER_CONCURRENCY
 * still sizes every connection the worker uses) and runs its setup.
 *
 * setup() is idempotent (CREATE ... IF NOT EXISTS + a version table), but it
 * takes no lock: two workers starting at the same moment on an EMPTY database
 * could race. Fine for one dev worker. Client project: run it once as a
 * deploy step, like our Drizzle migrations.
 */
export async function createCheckpointer(pool: Pool): Promise<PostgresSaver> {
  const checkpointer = new PostgresSaver(pool, undefined, { schema: CHECKPOINT_SCHEMA });
  await checkpointer.setup();
  return checkpointer;
}
