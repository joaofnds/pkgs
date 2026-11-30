import {
	ConsumerFailureReason,
	ConsumerLifetime,
	ConsumerObservation,
	ConsumerOutcome,
	PreparedConsumer,
} from "@joaofnds/flume";
import { ConsumerEndedError } from "./consumer-ended-error";
import { DeliveryGapWatcher } from "./delivery-gap-watcher";
import { joinCleanup } from "./join-cleanup";
import { NatsConsumer } from "./nats-consumer";

export class RebindingConsumer implements PreparedConsumer {
	readonly owner = new ConsumerLifetime("starting");
	readonly lifetime: ConsumerObservation;
	private current?: NatsConsumer;
	private unsubscribe?: () => void;
	private activated = false;
	private stopped = false;
	private closing?: Promise<void>;
	private suspended?: Promise<void>;
	private available = Promise.withResolvers<void>();
	private readonly revocation = new AbortController();
	readonly revoked: AbortSignal = this.revocation.signal;

	constructor(
		initial: NatsConsumer,
		private readonly gaps?: DeliveryGapWatcher,
	) {
		const handle = this;
		this.lifetime = Object.freeze({
			get state() {
				return handle.current?.lifetime.state ?? handle.owner.state;
			},
			terminal: this.owner.terminal,
			observeTerminal: this.owner.observeTerminal.bind(this.owner),
		});
		this.attach(initial);
	}

	get live(): boolean {
		return !this.stopped;
	}

	static failConnection(
		handles: Iterable<RebindingConsumer>,
		owner: ConsumerLifetime,
		reason: ConsumerFailureReason,
		cause: unknown,
		recoveryCause: unknown,
	): void {
		const live = [...handles].filter((handle) => handle.live);
		for (const handle of live) {
			handle.gaps?.end();
			handle.stopped = true;
			handle.available.resolve();
			handle.revocation.abort();
			handle.detach();
		}
		ConsumerLifetime.failConnection(
			[...live.map((handle) => handle.owner), owner],
			reason,
			cause,
			recoveryCause,
		);
	}

	activate(): Promise<void> {
		this.activated = true;
		if (this.stopped) return Promise.reject(new ConsumerEndedError());

		return (
			this.current?.activate() ??
			this.available.promise.then(() => this.activate())
		);
	}

	suspend(): Promise<void> {
		const current = this.detach();
		this.available = Promise.withResolvers<void>();
		this.owner.resume();
		this.owner.stall();
		this.suspended = Promise.resolve(current?.stop());
		return this.suspended;
	}

	install(next: NatsConsumer): void {
		if (this.stopped) {
			void next.stop().catch(() => {});
			return;
		}

		this.attach(next);
		if (this.activated) void next.activate().catch(() => {});
	}

	stop(): Promise<void> {
		if (this.closing) return this.closing;

		this.stopped = true;
		this.available.resolve();
		this.revocation.abort();
		this.owner.drain();
		const current = this.detach();
		this.closing = joinCleanup([this.suspended, current?.stop()])
			.finally(() => this.gaps?.stop())
			.finally(() => {
				this.owner.stop();
			});
		return this.closing;
	}

	finish(outcome: ConsumerOutcome): void {
		if (this.stopped) return;

		this.gaps?.end();
		this.stopped = true;
		this.available.resolve();
		this.revocation.abort();
		const retired = this.detach();
		this.suspended = retired?.stop() ?? this.suspended;
		// stop() exposes this failure even if the terminal observer runs first.
		void this.suspended?.catch(() => {});
		if (outcome.status === "terminal")
			this.owner.fail(outcome.reason, outcome.cause, outcome.scope);
		else this.owner.stop();
	}

	private attach(next: NatsConsumer): void {
		this.current = next;
		this.available.resolve();
		this.unsubscribe = next.lifetime.observeTerminal((outcome) =>
			this.finish(outcome),
		);
	}

	private detach(): NatsConsumer | undefined {
		this.unsubscribe?.();
		this.unsubscribe = undefined;
		const current = this.current;
		this.current = undefined;
		return current;
	}
}
