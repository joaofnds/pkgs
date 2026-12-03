import { Timer } from "../timer";

interface Scheduled {
	at: number;
	readonly wake: () => void;
	readonly period?: number;
}

export class FakeTimer implements Timer {
	private elapsed = 0;
	private sequence = 0;
	private readonly scheduled = new Map<number, Scheduled>();

	after(ms: number, wake: () => void): () => void {
		return this.schedule({ at: this.elapsed + Math.max(0, ms), wake });
	}

	afterUnref(ms: number, wake: () => void): () => void {
		return this.after(ms, wake);
	}

	every(ms: number, tick: () => void): () => void {
		const period = Math.max(1, ms);
		return this.schedule({ at: this.elapsed + period, wake: tick, period });
	}

	advance(ms: number): void {
		const until = this.elapsed + ms;
		for (let next = this.nextDue(until); next; next = this.nextDue(until)) {
			const [id, entry] = next;
			this.elapsed = entry.at;
			if (entry.period === undefined) this.scheduled.delete(id);
			else entry.at += entry.period;
			entry.wake();
		}
		this.elapsed = Math.max(this.elapsed, until);
	}

	private schedule(entry: Scheduled): () => void {
		const id = this.sequence++;
		this.scheduled.set(id, entry);
		return () => this.scheduled.delete(id);
	}

	private nextDue(until: number): [number, Scheduled] | undefined {
		let earliest: [number, Scheduled] | undefined;
		for (const candidate of this.scheduled) {
			if (candidate[1].at > until) continue;
			if (!earliest || candidate[1].at < earliest[1].at) earliest = candidate;
		}
		return earliest;
	}
}
