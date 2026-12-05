/**
 * Phase 10.3: keeps a long eval run under a provider's TOKENS-PER-MINUTE
 * limit, instead of running into 429s.
 *
 * Groq's free tier allows 8,000 tokens per minute for gpt-oss-120b, and one
 * of our calls uses ~2.5–3.5K. A sliding window remembers what was spent in
 * the last 60 s; after each call, `waitForRoom()` sleeps until there is room
 * for one more call (`reserve` tokens) under the limit. It's awaited inside
 * the agents' `onUsage` hook, so the NEXT call simply starts later.
 *
 * The worker doesn't need this: its BullMQ limiter and 429 handling pace
 * real traffic (4.3, 7.4). An eval fires calls back to back, by design.
 */
export class TokenPacer {
  private readonly spent: { at: number; tokens: number }[] = [];

  constructor(
    private readonly tokensPerMinute: number,
    /** Room to leave for the next call: about one call's tokens. */
    private readonly reserve: number,
    private readonly now: () => number = Date.now,
    private readonly sleep: (ms: number) => Promise<void> = (ms) =>
      new Promise((resolve) => setTimeout(resolve, ms)),
  ) {
    if (reserve >= tokensPerMinute) throw new RangeError("reserve must be below the limit");
  }

  record(tokens: number): void {
    this.spent.push({ at: this.now(), tokens });
  }

  /** Tokens spent in the last 60 s. */
  used(): number {
    const since = this.now() - 60_000;
    while (this.spent.length > 0 && this.spent[0]!.at <= since) this.spent.shift();
    return this.spent.reduce((sum, s) => sum + s.tokens, 0);
  }

  /** Sleeps until `reserve` more tokens fit. Returns how long it waited (ms). */
  async waitForRoom(): Promise<number> {
    let waited = 0;
    while (this.used() + this.reserve > this.tokensPerMinute) {
      // The oldest entry leaves the window first: wait exactly until then.
      const ms = Math.max(1, this.spent[0]!.at + 60_000 - this.now() + 50);
      await this.sleep(ms);
      waited += ms;
    }
    return waited;
  }
}
