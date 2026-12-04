import {
	ConsumerLifetime,
	DeliveredMessage,
	FlumeInstance,
	PreparedConsumer,
	reconnectDelayMs,
	Subscription,
} from "@joaofnds/flume";
import { Consumer, ConsumerMessages } from "@nats-io/jetstream";
import { NatsConnectionState } from "./nats-connection-state";
import { NatsDeliveredMessage } from "./nats-delivered-message";
import { pullSubject } from "./nats-names";
import { reportsUnansweredPull } from "./unanswered-pull";

export const MAX_PULL_EXPIRY_MS = 5_000;

export function pullExpiryMs(leaseMs: number): number {
	return Math.min(MAX_PULL_EXPIRY_MS, Math.floor(leaseMs / 6));
}

export class NatsCompetingConsumer implements PreparedConsumer {
	private readonly owner = new ConsumerLifetime("starting");
	readonly lifetime = this.owner.observation;
	private readonly inFlight = new Set<Promise<void>>();
	private readonly stopped = Promise.withResolvers<void>();
	private pull?: ConsumerMessages;
	private reading?: Promise<void>;
	private stopping = false;
	private unwatch: (() => void)[] = [];

	constructor(
		private readonly sub: Subscription,
		private readonly deliver: (msg: DeliveredMessage) => Promise<void>,
		private readonly consumer: Consumer,
		private readonly connection: NatsConnectionState,
		private readonly instance: FlumeInstance,
	) {}

	async activate(): Promise<void> {
		const subject = pullSubject(this.sub);
		this.unwatch = [
			this.connection.onDisconnect(() => this.owner.stall()),
			this.connection.onPublishDenied((denial) => {
				if (denial.subject === subject) this.end(denial);
			}),
		];
		this.owner.resume();
		this.reading = this.read();
	}

	async stop(): Promise<void> {
		this.halt();

		await this.reading;
		await Promise.all(this.inFlight);
		this.owner.stop();
	}

	private async read(): Promise<void> {
		let unanswered = 0;
		while (!this.stopping) {
			const free = this.sub.slots - this.inFlight.size;
			if (free === 0) {
				await Promise.race(this.inFlight);
				continue;
			}

			try {
				if (await this.fetch(free)) {
					unanswered = 0;
					this.progressed();
				} else {
					this.owner.stall();
					await this.pause(
						reconnectDelayMs(this.instance.random, unanswered++),
					);
				}
			} catch (cause) {
				this.end(cause);
			}
		}
	}

	private progressed(): void {
		if (this.connection.connected) this.owner.resume();
	}

	private async pause(delayMs: number): Promise<void> {
		const woken = Promise.withResolvers<void>();
		const cancel = this.instance.clock.after(delayMs, woken.resolve);
		try {
			await Promise.race([woken.promise, this.stopped.promise]);
		} finally {
			cancel();
		}
	}

	private halt(): void {
		this.stopping = true;
		this.stopped.resolve();
		for (const unwatch of this.unwatch) unwatch();
		this.pull?.stop();
	}

	private end(cause: unknown): void {
		if (this.stopping) return;

		this.halt();
		this.owner.fail("failed", cause);
	}

	/** Resolves false when no server answered the pull, which a later pull can survive. */
	private async fetch(free: number): Promise<boolean> {
		const pull = await this.consumer.fetch({
			max_messages: free,
			expires: pullExpiryMs(this.sub.leaseMs),
		});
		this.pull = pull;
		const unanswered = reportsUnansweredPull(pull.status());
		if (this.stopping) pull.stop();

		try {
			for await (const msg of pull) {
				this.progressed();
				this.dispatch(new NatsDeliveredMessage(this.sub.topic, msg));
			}
			return true;
		} catch (cause) {
			if (await unanswered) return false;
			throw cause;
		}
	}

	private dispatch(msg: NatsDeliveredMessage): void {
		const delivery = this.deliver(msg)
			.catch((cause) => this.end(cause))
			.finally(() => this.inFlight.delete(delivery));
		this.inFlight.add(delivery);
	}
}
