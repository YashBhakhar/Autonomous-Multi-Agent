// sliding 60 s window that keeps an eval run under the provider's tokens-per-minute limit
export class TokenPacer {
  private readonly spent: { at: number; tokens: number }[] = [];

  constructor(
    private readonly tokensPerMinute: number,
    // room to leave for the next call, about one call's tokens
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

  used(): number {
    const since = this.now() - 60_000;
    while (this.spent.length > 0 && this.spent[0]!.at <= since) this.spent.shift();
    return this.spent.reduce((sum, s) => sum + s.tokens, 0);
  }

  // returns ms waited
  async waitForRoom(): Promise<number> {
    let waited = 0;
    while (this.used() + this.reserve > this.tokensPerMinute) {
      // wait until the oldest entry leaves the window, plus 50 ms slack
      const ms = Math.max(1, this.spent[0]!.at + 60_000 - this.now() + 50);
      await this.sleep(ms);
      waited += ms;
    }
    return waited;
  }
}
