// langgraph saves the graph state after every node, keyed by job id. its tables
// live in their own `langgraph` schema so drizzle migrations never touch them.
import { PostgresSaver } from "@langchain/langgraph-checkpoint-postgres";

type Pool = ConstructorParameters<typeof PostgresSaver>[0];

export const CHECKPOINT_SCHEMA = "langgraph";

// setup() is idempotent but takes no lock: two workers starting on an empty db could race
export async function createCheckpointer(pool: Pool): Promise<PostgresSaver> {
  const checkpointer = new PostgresSaver(pool, undefined, { schema: CHECKPOINT_SCHEMA });
  await checkpointer.setup();
  return checkpointer;
}
