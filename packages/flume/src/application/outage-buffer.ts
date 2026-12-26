import { Topic } from "../domain/topic";
import { Deadline } from "../mechanism/deadline";
import { InFlightWork } from "../mechanism/in-flight-work";
import { Room } from "../mechanism/room";
import { untilAborted } from "../mechanism/until-aborted";
import { Clock } from "../ports/clock";
import { Random } from "../ports/random";
import { FailedEmit, HeldEmit } from "./held-emit";
import { isOutage } from "./is-outage";
import { WaitingEmits } from "./waiting-emits";

const OUTAGE_BUFFER_MAX_COUNT = 10_000;
const OUTAGE_BUFFER_MAX_BYTES = 16 * 1024 * 1024;

export interface OutageBufferOptions {
	readonly holdMs: number;
	readonly clock: Clock;
	readonly random: Random;
}

export class OutageBuffer {
	private readonly room = new Room({
		count: OUTAGE_BUFFER_MAX_COUNT,
		bytes: OUTAGE_BUFFER_MAX_BYTES,
	});
	private readonly firstAttempts = new InFlightWork();
	private readonly held = new Set<HeldEmit>();
	private readonly waiting = new Map<string, WaitingEmits>();
	private readonly closed = new AbortController();

	constructor(private readonly options: OutageBufferOptions) {}

	track(firstAttempt: Promise<void>): Promise<void> {
		return this.isOn ? this.firstAttempts.track(firstAttempt) : firstAttempt;
	}

	async hold(failed: FailedEmit): Promise<void> {
		if (!this.takes(failed)) throw failed.failure;

		const { clock, holdMs } = this.options;
		const emit = new HeldEmit(failed, new Deadline(clock, holdMs));
		const waiting = this.waitingFor(failed.event.topic);
		const cancelExpiry = emit.onExpiry(() => waiting.giveUp(emit));

		this.room.take(failed.bytes);
		this.held.add(emit);
		waiting.add(emit);

		try {
			await emit.stored;
		} finally {
			this.room.free(failed.bytes);
			this.held.delete(emit);
			cancelExpiry();
		}
	}

	async close(cutoff: AbortSignal): Promise<void> {
		await Promise.allSettled([untilAborted(this.emptied(), cutoff)]);
		this.giveUp();
	}

	giveUp(): void {
		this.closed.abort();
		for (const waiting of this.waiting.values()) waiting.giveUpAll();
	}

	private get isOn(): boolean {
		return this.options.holdMs > 0;
	}

	private async emptied(): Promise<void> {
		await this.firstAttempts.settled();
		while (this.held.size > 0) {
			await Promise.allSettled(Array.from(this.held, (emit) => emit.stored));
		}
	}

	private takes({ failure, bytes }: FailedEmit): boolean {
		return (
			this.isOn &&
			!this.closed.signal.aborted &&
			isOutage(failure) &&
			this.room.fits(bytes)
		);
	}

	private waitingFor(topic: Topic): WaitingEmits {
		const known = this.waiting.get(topic.name);
		if (known !== undefined) return known;

		const { clock, random } = this.options;
		const waiting = new WaitingEmits({
			clock,
			random,
			closed: this.closed.signal,
			emptied: () => this.waiting.delete(topic.name),
		});

		this.waiting.set(topic.name, waiting);
		void waiting.resendUntilNoneWaits();

		return waiting;
	}
}
