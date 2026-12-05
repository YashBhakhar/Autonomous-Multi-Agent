// groq 429 text: "...on tokens per day (TPD): Limit 200000, Used 199870, Requested 3011. Please try again in 21m40s..."
// keep the limit, numbers and retry time, drop the org id
export function quotaHint(message: string): string {
  const limit = /on (tokens per \w+ \(\w+\)|requests per \w+ \(\w+\))/.exec(message)?.[1];
  const numbers = /Limit \d+, Used \d+, Requested \d+/.exec(message)?.[0];
  const retry = /try again in ((?:\d+(?:\.\d+)?[hms])+)/.exec(message)?.[1];
  if (!limit && !retry) return message.slice(0, 160);
  return [limit, numbers, retry && `try again in ${retry}`].filter(Boolean).join(": ");
}
