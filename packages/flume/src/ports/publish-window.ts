import { InvalidFlumeConfigurationError } from "../domain/invalid-flume-configuration-error";
import { Clock } from "./clock";
import { PublishAdmissionError } from "./publish-admission-error";
import {
	PublishWindowOptions,
	resolvePublishSettings,
	TransportSettings,
} from "./transport-settings";

export type { PublishWindowOptions } from "./transport-settings";

export interface PublishReservation {
	readonly deadline: number;
	remainingMs(): number;
	release(): void;
}

interface PendingPublish {
	readonly deadline: number;
	owners: number;
}

export class PublishWindow {
	private readonly staged = new WeakMap<PublishReservation, PendingPublish>();
	private count = 0;
	private bytes = 0;
	readonly limits: Readonly<Required<PublishWindowOptions>>;

	constructor(
		private readonly clock: Clock,
		options: PublishWindowOptions | TransportSettings = {},
		scope: "transport" | "dispatcher" = "transport",
	) {
		this.limits =
			scope === "transport" && options instanceof TransportSettings
				? options.publish
				: resolvePublishSettings(options, "admission", scope).limits;
	}

	static forDispatcher(
		clock: Clock,
		options?: Pick<PublishWindowOptions, "maxCount" | "maxBytes">,
	): PublishWindow {
		return new PublishWindow(clock, options, "dispatcher");
	}

	snapshot() {
		return { count: this.count, bytes: this.bytes };
	}

	stage(bytes: number): PublishReservation {
		const publish = this.newPublish();
		const reservation = this.charge(publish, bytes);
		this.staged.set(reservation, publish);
		return reservation;
	}

	transport(bytes: number, staged?: PublishReservation): PublishReservation {
		if (!staged) return this.charge(this.newPublish(), bytes);

		const publish = this.staged.get(staged);
		if (!publish) throw new PublishAdmissionError("reservation");
		if (this.clock.monotonicNow() >= publish.deadline)
			throw new PublishAdmissionError("deadline");

		const transport = this.charge(publish, bytes);
		this.staged.delete(staged);
		return transport;
	}

	private newPublish(): PendingPublish {
		if (this.count >= this.limits.maxCount) throw new PublishAdmissionError();

		return {
			deadline: this.clock.monotonicNow() + this.limits.timeoutMs,
			owners: 0,
		};
	}

	private charge(publish: PendingPublish, bytes: number): PublishReservation {
		if (!Number.isSafeInteger(bytes) || bytes < 0)
			throw new InvalidFlumeConfigurationError(
				"publish.bytes",
				"a nonnegative safe integer",
			);
		if (bytes > this.limits.maxBytes - this.bytes)
			throw new PublishAdmissionError();

		if (publish.owners === 0) this.count++;
		publish.owners++;
		this.bytes += bytes;

		let released = false;
		const reservation: PublishReservation = Object.freeze({
			deadline: publish.deadline,
			remainingMs: () =>
				Math.max(0, Math.ceil(publish.deadline - this.clock.monotonicNow())),
			release: () => {
				if (released) return;

				released = true;
				this.staged.delete(reservation);
				this.bytes -= bytes;
				if (--publish.owners === 0) this.count--;
			},
		});
		return reservation;
	}
}
