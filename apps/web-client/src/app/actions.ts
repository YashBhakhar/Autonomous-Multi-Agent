"use server";

import { JobInputSchema } from "@repo/shared-types";
import { redirect } from "next/navigation";
import { createJob, RateLimitedError } from "@/lib/api";

export interface SubmitJobState {
  /** What the user typed, so the form can show it again after an error. */
  values: { query: string; url: string; bypassCache: boolean };
  fieldErrors?: { query?: string; url?: string };
  formError?: string;
}

/**
 * SERVER ACTION: runs on the Next.js server, called by the <form> in the
 * browser (Next generates the HTTP call). So the POST to the gateway is
 * server-to-server, and the browser never needs CORS for it.
 */
export async function submitJob(
  _previous: SubmitJobState,
  formData: FormData,
): Promise<SubmitJobState> {
  const values = {
    query: String(formData.get("query") ?? ""),
    url: String(formData.get("url") ?? "").trim(),
    // An unticked checkbox is simply absent from the form data.
    bypassCache: formData.has("bypassCache"),
  };

  // The SAME schema the gateway validates with (from @repo/shared-types), so
  // the user gets field errors here instead of a raw 400 from the API.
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

  // Outside the try: redirect() works by THROWING a special error that Next
  // catches, so a catch block around it would swallow the redirect.
  redirect(`/jobs/${jobId}`);
}
