export class DirectSends {
  private phases = new Map<string, "preparing" | "sending">();

  phase(key: string) { return this.phases.get(key); }

  async run(key: string, work: (sending: () => void) => Promise<void>, render: () => void) {
    if (this.phases.has(key)) return;
    this.phases.set(key, "preparing");
    try {
      await work(() => {
        this.phases.set(key, "sending");
        render();
      });
    } finally {
      this.phases.delete(key);
      render();
    }
  }
}
