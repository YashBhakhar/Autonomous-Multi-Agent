"use client";

import { useActionState } from "react";
import type { SubmitJobState } from "./actions";
import { submitJob } from "./actions";

const initialState: SubmitJobState = { values: { query: "", url: "", bypassCache: false } };

const inputClass =
  "w-full rounded-md border border-zinc-300 bg-white px-3 py-2 text-sm outline-none focus:border-zinc-500 focus:ring-2 focus:ring-zinc-200 dark:border-zinc-700 dark:bg-zinc-900 dark:focus:ring-zinc-800";

/**
 * A CLIENT component ("use client") because it needs browser-side state:
 * `useActionState` holds the action's last result (errors) and `pending`.
 * The form still works as a plain HTML form before the JavaScript loads.
 */
export function NewJobForm() {
  const [state, formAction, pending] = useActionState(submitJob, initialState);

  return (
    <form action={formAction} className="space-y-4">
      <div className="space-y-1">
        <label htmlFor="query" className="text-sm font-medium">
          Research question
        </label>
        {/* `key` re-creates the input when the action returns, so defaultValue
            (what the user typed) is shown again after React resets the form. */}
        <textarea
          key={`q-${state.values.query}`}
          id="query"
          name="query"
          rows={3}
          required
          defaultValue={state.values.query}
          placeholder="Compare pgvector HNSW and IVFFlat indexes"
          className={inputClass}
          aria-invalid={Boolean(state.fieldErrors?.query)}
        />
        {state.fieldErrors?.query && (
          <p className="text-sm text-red-600 dark:text-red-400">{state.fieldErrors.query}</p>
        )}
      </div>

      <div className="space-y-1">
        <label htmlFor="url" className="text-sm font-medium">
          Source URL <span className="font-normal text-zinc-500">(optional)</span>
        </label>
        <input
          key={`u-${state.values.url}`}
          id="url"
          name="url"
          type="text"
          inputMode="url"
          defaultValue={state.values.url}
          placeholder="https://example.com/article"
          className={inputClass}
          aria-invalid={Boolean(state.fieldErrors?.url)}
        />
        {state.fieldErrors?.url && (
          <p className="text-sm text-red-600 dark:text-red-400">{state.fieldErrors.url}</p>
        )}
      </div>

      {/* Phase 8.3: a plain checkbox posts "on" when ticked and NOTHING when
          not, so the server action reads it as `formData.has("bypassCache")`. */}
      <label className="flex items-start gap-2 text-sm">
        <input
          key={`b-${state.values.bypassCache}`}
          type="checkbox"
          name="bypassCache"
          defaultChecked={state.values.bypassCache}
          className="mt-0.5 size-4 rounded border-zinc-300 dark:border-zinc-700"
        />
        <span>
          Skip the cache
          <span className="block text-xs text-zinc-500">
            Run the agents again even if this question was answered recently. The new answer
            replaces the cached one.
          </span>
        </span>
      </label>

      {state.formError && (
        <p className="rounded-md bg-red-50 px-3 py-2 text-sm text-red-700 dark:bg-red-950 dark:text-red-300">
          {state.formError}
        </p>
      )}

      <button
        type="submit"
        disabled={pending}
        className="rounded-md bg-zinc-900 px-4 py-2 text-sm font-medium text-white hover:bg-zinc-700 disabled:opacity-50 dark:bg-zinc-100 dark:text-zinc-900 dark:hover:bg-zinc-300"
      >
        {pending ? "Submitting…" : "Start research"}
      </button>
    </form>
  );
}
