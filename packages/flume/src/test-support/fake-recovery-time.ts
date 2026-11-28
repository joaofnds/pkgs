import { RecoveryTime } from "../ports/recovery/recovery-time";

export class FakeRecoveryTime implements RecoveryTime {
	private current = 0;
	private readonly timers = new Map<() => void, number>();
	sample = 0;
	now = () => this.current;
	random = () => this.sample;

	after(ms: number, wake: () => void): () => void {
		this.timers.set(wake, this.current + Math.ceil(ms));
		return () => this.timers.delete(wake);
	}

	async advance(ms: number): Promise<void> {
		const until = this.current + ms;
		for (;;) {
			await new Promise<void>((resolve) => setImmediate(resolve));
			const at = Math.min(...this.timers.values());
			if (at > until) break;
			this.current = at;
			for (const [wake, due] of this.timers) {
				if (due !== at) continue;
				this.timers.delete(wake);
				wake();
			}
		}
		this.current = until;
	}

	get pendingTimers(): number {
		return this.timers.size;
	}
}
