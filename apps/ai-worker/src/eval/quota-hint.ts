/**
 * The useful part of Groq's 429 text: which limit, the numbers, and when to
 * come back ("...on tokens per day (TPD): Limit 200000, Used 199870,
 * Requested 3011. Please try again in 21m40s..."). Drops the organization id.
 * Falls back to the start of the message when it isn't in that shape.
 */
export function quotaHint(message: string): string {
  const limit = /on (tokens per \w+ \(\w+\)|requests per \w+ \(\w+\))/.exec(message)?.[1];
  const numbers = /Limit \d+, Used \d+, Requested \d+/.exec(message)?.[0];
  const retry = /try again in ((?:\d+(?:\.\d+)?[hms])+)/.exec(message)?.[1];
  if (!limit && !retry) return message.slice(0, 160);
  return [limit, numbers, retry && `try again in ${retry}`].filter(Boolean).join(": ");
}
