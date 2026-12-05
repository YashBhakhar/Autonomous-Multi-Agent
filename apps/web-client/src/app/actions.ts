"use server";

import { JobInputSchema } from "@repo/shared-types";
import { redirect } from "next/navigation";
import { createJob, RateLimitedError } from "@/lib/api";

export interface SubmitJobState {
  values: { query: string; url: string; bypassCache: boolean };
  fieldErrors?: { query?: string; url?: string };
  formError?: string;
}

export async function submitJob(
  _previous: SubmitJobState,
  formData: FormData,
): Promise<SubmitJobState> {
  const values = {
    query: String(formData.get("query") ?? ""),
    url: String(formData.get("url") ?? "").trim(),
    bypassCache: formData.has("bypassCache"),
  };

  const parsed = JobInputSchema.safeParse({
    query: values.query,
    url: values.url || undefined,
    bypassCache: values.bypassCache,
  });
  if (!parsed.success) {
    const fieldErrors: SubmitJobState["fieldErrors"] = {};
    for (const issue of parsed.error.issues) {
      const field = issue.path[0];
      if (field === "query" || field === "url") fieldErrors[field] ??= issue.message;
    }
    return { values, fieldErrors };
  }

  let jobId: string;
  try {
    ({ jobId } = await createJob(parsed.data));
  } catch (err) {
    if (err instanceof RateLimitedError) {
      return {
        values,
        formError: `Too many jobs submitted. Try again in ${err.retryAfterSeconds}s.`,
      };
    }
    console.error(err);
    return { values, formError: "Couldn't reach the API gateway. Is `pnpm dev:gateway` running?" };
  }

  // keep outside the try: redirect() throws, and a catch would swallow it
  redirect(`/jobs/${jobId}`);
}
