import { ReportSchema } from "@repo/shared-types";
import type { CitedPassage, Finding, Report } from "@repo/shared-types";
import { hostname, isWebUrl } from "@/lib/format";
import {
  describeLocation,
  findingAnchor,
  numberSources,
  passageUrl,
  sourceAnchor,
} from "@/lib/report";
import type { FindingList, NumberedSource } from "@/lib/report";
import { OpenSourceFromHash, SourceLink } from "./source-link";

/**
 * Phase 9.3: the job's report, rendered for a reader: the summary, the
 * points with numbered citation markers, and the numbered sources, each
 * expanding to the passage it came from.
 *
 * A Server Component: the report and the passages arrive with the HTML, and
 * the only browser code is SourceLink (opening a passage on click).
 *
 * The report is validated, like any data crossing a boundary. A job completed
 * before 7.3 stored `{ summary }` only: its summary is shown, labelled.
 *
 * @param passages The cited passages' text by chunk id, or null if they
 *   couldn't be loaded (the report is still shown, without them).
 */
export function ReportView({
  result,
  passages,
}: {
  result: unknown;
  passages: Map<number, CitedPassage> | null;
}) {
  const parsed = ReportSchema.safeParse(result);
  if (!parsed.success) return <OlderResult result={result} />;
  const report = parsed.data;
  const { sources, numberOf } = numberSources(report);
  const lists = { report, numberOf };

  return (
    <section aria-labelledby="report-heading" className="space-y-6">
      <OpenSourceFromHash />
      <div className="space-y-3">
        <h2 id="report-heading" className="text-lg font-semibold tracking-tight">
          Report
        </h2>
        {report.review && <ReviewNote review={report.review} report={report} />}
        <p id="summary" className="scroll-mt-4 text-base leading-relaxed">
          {report.summary}
        </p>
      </div>

      {report.keyFindings.length > 0 ? (
        <>
          <Points title="Key findings" list="keyFindings" {...lists} />
          <Points
            title="Opportunities"
            list="opportunities"
            empty="The sources don't mention any."
            {...lists}
          />
          <Points title="Risks" list="risks" empty="The sources don't mention any." {...lists} />
        </>
      ) : (
        // The worker's "nothing found" report: an honest answer, not an error.
        <p className="text-sm text-zinc-500">The sources had no facts on this question.</p>
      )}

      {sources.length > 0 && <Sources sources={sources} passages={passages} />}

      <details className="text-xs text-zinc-500">
        <summary className="cursor-pointer select-none">Raw JSON (for developers)</summary>
        <pre
          data-testid="report-json"
          className="mt-2 max-h-[32rem] overflow-auto rounded-md border border-zinc-200 bg-zinc-50 p-4 leading-relaxed dark:border-zinc-800 dark:bg-zinc-900"
        >
          {JSON.stringify(result, null, 2)}
        </pre>
      </details>
    </section>
  );
}

/**
 * How the Critic loop ended (7.4). "Unverified" is the important case: the
 * Critic still saw problems in the best draft, so the reader is told WHERE,
 * with links to those points.
 */
function ReviewNote({ review, report }: { review: NonNullable<Report["review"]>; report: Report }) {
  const revisions = review.chosenDraft - 1;
  if (review.verdict === "passed") {
    return (
      <p data-testid="review-verdict" className="text-sm text-green-800 dark:text-green-400">
        ✓ Checked by the Critic: every point cites a source that backs it
        {revisions > 0 && ` (after ${revisions} revision${revisions > 1 ? "s" : ""})`}.
      </p>
    );
  }
  return (
    <div
      data-testid="review-verdict"
      role="note"
      className="space-y-2 rounded-md border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-900 dark:border-amber-800 dark:bg-amber-950 dark:text-amber-200"
    >
      <p className="font-medium">
        Unverified: after {review.drafts} drafts, the Critic still found problems. Read these parts
        with care.
      </p>
      {review.openIssues.length > 0 && (
        <ul className="list-disc space-y-1 pl-5">
          {review.openIssues.map((issue, i) => {
            const { label, anchor } = describeLocation(issue.where, report);
            return (
              <li key={i}>
                {anchor ? (
                  <a href={`#${anchor}`} className="font-medium underline underline-offset-2">
                    {label}
                  </a>
                ) : (
                  <span className="font-medium">{label}</span>
                )}
                : {issue.problem}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

/** One list of points (key findings, opportunities or risks). */
function Points({
  title,
  list,
  report,
  numberOf,
  empty,
}: {
  title: string;
  list: FindingList;
  report: Report;
  numberOf: (chunkId: number) => number | undefined;
  /** Shown when the list is empty; without it, an empty list isn't shown. */
  empty?: string;
}) {
  const points = report[list];
  if (points.length === 0 && !empty) return null;
  return (
    <div className="space-y-2">
      <h3 className="text-sm font-semibold">{title}</h3>
      {points.length === 0 ? (
        <p className="text-sm text-zinc-500">{empty}</p>
      ) : (
        <ul className="space-y-2">
          {points.map((finding, i) => (
            <Point
              key={i}
              id={findingAnchor(list, i)}
              finding={finding}
              report={report}
              numberOf={numberOf}
            />
          ))}
        </ul>
      )}
    </div>
  );
}

function Point({
  id,
  finding,
  report,
  numberOf,
}: {
  id: string;
  finding: Finding;
  report: Report;
  numberOf: (chunkId: number) => number | undefined;
}) {
  return (
    <li
      id={id}
      // scroll-mt: room above when jumped to; target: highlights the point a
      // Critic link jumped to.
      className="scroll-mt-4 rounded-md border-l-2 border-zinc-300 py-1 pl-3 text-sm leading-relaxed target:border-amber-500 target:bg-amber-50 dark:border-zinc-700 dark:target:bg-amber-950"
    >
      {finding.text}
      {finding.citations.map((chunkId) => {
        const n = numberOf(chunkId);
        const citation = report.citations.find((c) => c.chunkId === chunkId);
        // Can't happen for a report that passed ReportSchema; skip rather than crash.
        if (n === undefined || !citation) return null;
        return <SourceLink key={chunkId} n={n} title={sourceTitle(citation)} />;
      })}
    </li>
  );
}

/** "Retrieval-augmented generation › Applications" */
const sourceTitle = ({ title, url, section }: NumberedSource["citation"]) =>
  [title ?? hostname(url), section].filter(Boolean).join(" › ");

function Sources({
  sources,
  passages,
}: {
  sources: NumberedSource[];
  passages: Map<number, CitedPassage> | null;
}) {
  return (
    <div className="space-y-2">
      <h3 className="text-sm font-semibold">Sources</h3>
      <p className="text-xs text-zinc-500">
        Click a source, or a [number] in the report, to read the passage the point is based on.
      </p>
      <ol className="space-y-1">
        {sources.map(({ n, citation }) => {
          const passage = passages?.get(citation.chunkId);
          return (
            <li key={n}>
              <details
                id={sourceAnchor(n)}
                className="group scroll-mt-4 rounded-md border border-zinc-200 bg-white text-sm target:ring-2 target:ring-blue-400 dark:border-zinc-800 dark:bg-zinc-900"
              >
                <summary className="flex cursor-pointer list-none items-baseline gap-2 px-3 py-2 select-none [&::-webkit-details-marker]:hidden">
                  <span className="w-6 shrink-0 text-xs font-medium text-blue-700 tabular-nums dark:text-blue-400">
                    [{n}]
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="font-medium">{citation.title ?? hostname(citation.url)}</span>
                    {citation.section && (
                      <span className="text-zinc-500"> › {citation.section}</span>
                    )}
                    <span className="block text-xs text-zinc-500">{hostname(citation.url)}</span>
                  </span>
                  <span
                    aria-hidden
                    className="text-xs text-zinc-400 transition-transform group-open:rotate-90"
                  >
                    ▶
                  </span>
                </summary>
                <div className="space-y-2 border-t border-zinc-200 px-3 py-3 dark:border-zinc-800">
                  {passage ? (
                    // Text from a web page: rendered as TEXT (React escapes it),
                    // never as HTML. pre-line keeps its paragraph breaks.
                    <blockquote className="border-l-2 border-blue-300 pl-3 leading-relaxed whitespace-pre-line text-zinc-700 dark:border-blue-800 dark:text-zinc-300">
                      {passage.content}
                    </blockquote>
                  ) : (
                    <p className="text-zinc-500">
                      {passages
                        ? "This passage is no longer stored: its source was removed after the report was written."
                        : "The passage couldn't be loaded right now. Reload the page to try again."}
                    </p>
                  )}
                  {isWebUrl(citation.url) && (
                    <a
                      href={passage ? passageUrl(citation.url, passage.content) : citation.url}
                      target="_blank"
                      rel="noopener noreferrer nofollow"
                      className="inline-block text-xs text-blue-700 underline underline-offset-2 dark:text-blue-400"
                    >
                      Open it on {hostname(citation.url)} ↗
                    </a>
                  )}
                </div>
              </details>
            </li>
          );
        })}
      </ol>
    </div>
  );
}

/**
 * A result stored before Phase 7.3 (`{ summary }` only), or an unknown shape:
 * show what we can, and say why it looks different.
 */
function OlderResult({ result }: { result: unknown }) {
  const summary =
    typeof result === "object" && result !== null && "summary" in result
      ? (result as { summary: unknown }).summary
      : undefined;
  return (
    <section aria-labelledby="report-heading" className="space-y-2">
      <h2 id="report-heading" className="text-lg font-semibold tracking-tight">
        Result
      </h2>
      <p className="text-xs text-zinc-500">
        From an older version of the pipeline (before reports had findings and sources).
      </p>
      {typeof summary === "string" ? (
        <p className="text-base leading-relaxed">{summary}</p>
      ) : (
        <pre
          data-testid="report-json"
          className="overflow-auto rounded-md border border-zinc-200 bg-zinc-50 p-4 text-xs dark:border-zinc-800 dark:bg-zinc-900"
        >
          {JSON.stringify(result, null, 2)}
        </pre>
      )}
    </section>
  );
}
