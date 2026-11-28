// Sends one API call at a time and stays under an hourly cap (Meta allows ~750 private replies/hour).
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export class SendQueue {
  constructor({ maxPerHour = 600, log } = {}) {
    this.maxPerHour = maxPerHour;
    this.log = log;
    this.sent = [];
    this.tail = Promise.resolve();
  }

  run(fn) {
    const job = this.tail.then(async () => {
      await this.waitForSlot();
      this.sent.push(Date.now());
      return fn();
    });
    this.tail = job.catch(() => {});
    return job;
  }

  async waitForSlot() {
    for (;;) {
      const cutoff = Date.now() - 60 * 60 * 1000;
      while (this.sent.length && this.sent[0] <= cutoff) this.sent.shift();
      if (this.sent.length < this.maxPerHour) return;
      const wait = this.sent[0] - cutoff + 50;
      this.log?.warn(`Hourly send limit (${this.maxPerHour}) reached; waiting ${Math.ceil(wait / 1000)}s.`);
      await sleep(wait);
    }
  }
}
