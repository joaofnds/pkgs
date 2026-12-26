import {
	Clock,
	ConsumerFailureReason,
	DeliveryMode,
	TopologyLostError,
} from "@joaofnds/flume";
import {
	ConsumerLifetime,
	ConsumerTerms,
	DeliveredMessage,
	DeliverySlots,
	FlumeInstance,
	PreparedConsumer,
	Subscription,
} from "@joaofnds/flume/adapter";

import { LossReportingPublisher } from "./loss-reporting-publisher";
import { NatsConnectionState } from "./nats-connection-state";
import { ParkingPublisher } from "./nats-delivered-message";
import { NatsRoute, RouteContext } from "./nats-route";
import { PullBackoff } from "./pull-backoff";
import { classifyPullError } from "./pull-failure";
import { Pull, PulledStreams } from "./pull-source";
import { PullOutcome, RedriveLooks } from "./redrive-looks";

interface RedriveRoute {
	readonly route: NatsRoute;
	readonly looks: RedriveLooks;
}

export interface NatsConsumerOptions {
	readonly sub: Subscription;
	readonly terms: ConsumerTerms;
	readonly deliver: (msg: DeliveredMessage) => Promise<void>;
	readonly streams: PulledStreams;
	readonly connection: NatsConnectionState;
	readonly instance: FlumeInstance;
	readonly parking: ParkingPublisher;
	readonly deletePosition: () => Promise<void>;
}

export class NatsConsumer implements PreparedConsumer {
	private readonly owner = new ConsumerLifetime("starting");
	readonly lifetime = this.owner.observation;
	private readonly topic: NatsRoute;
	private readonly topicBackoff: PullBackoff;
	private readonly redrive?: RedriveRoute;
	private readonly slots: DeliverySlots;
	private wake = () => {};
	private pull?: Pull;
	private reading?: Promise<void>;
	private stopping = false;
	private watches: readonly (() => void)[] = [];

	private readonly sub: Subscription;
	private readonly deliver: (msg: DeliveredMessage) => Promise<void>;
	private readonly connection: NatsConnectionState;
	private readonly clock: Clock;
	private readonly deletePosition: () => Promise<void>;

	constructor(options: NatsConsumerOptions) {
		const { sub, terms, streams, connection, instance } = options;
		const { clock, random } = instance;
		const context: RouteContext = {
			sub,
			terms,
			connection,
			instance,
			parking: new LossReportingPublisher(options.parking, (loss) =>
				this.end("lost", loss),
			),
			unsettled: (route) => void this.endIfGone(route),
		};

		this.sub = sub;
		this.slots = terms.slots;
		this.deliver = options.deliver;
		this.connection = connection;
		this.clock = clock;
		this.deletePosition = options.deletePosition;
		this.topic = new NatsRoute("topic", streams.topic, context);
		this.topicBackoff = new PullBackoff(random, terms);
		if (streams.redrive) {
			this.redrive = {
				route: new NatsRoute("redrive", streams.redrive, context),
				looks: new RedriveLooks(clock, new PullBackoff(random, terms)),
			};
		}
	}

	async activate(): Promise<void> {
		this.watches = [
			this.connection.onPublishDenied((denial) => {
				if (this.needs(denial.subject)) this.end("permission", denial);
			}),
			this.connection.onChange(() => {
				if (!this.connection.connected) this.pull?.stop();
			}),
		];

		this.owner.run();
		this.reading = this.read();
	}

	async stop(): Promise<void> {
		this.stopping = true;
		this.wake();
		this.pull?.drain();

		await this.reading;
		this.unwatch();

		await this.slots.settled();

		if (this.sub.delivery === DeliveryMode.Broadcast) {
			await this.leavePosition();
		}

		this.owner.stop();
	}

	private needs(subject: string): boolean {
		return [this.topic, this.redrive?.route].some((route) =>
			route?.needs(subject),
		);
	}

	private async leavePosition(): Promise<void> {
		if (!this.connection.connected) return;

		try {
			await this.deletePosition();
		} catch (cause) {
			this.owner.sweepFailed(cause);
		}
	}

	private async read(): Promise<void> {
		while (!this.stopping) {
			if (this.connection.reconnecting) {
				await this.untilWoken();
				continue;
			}

			if (this.slots.free === 0) {
				await this.slots.freed();
				continue;
			}

			await this.pullRedriven();

			if (
				this.slots.free === 0 ||
				this.stopping ||
				this.connection.reconnecting
			) {
				continue;
			}

			const pulled = await this.pulled(this.topic);
			if (pulled === "failed") {
				await this.pause(this.topicBackoff.failed());
			} else {
				this.topicBackoff.succeeded();
			}
		}
	}

	private async pullRedriven(): Promise<void> {
		if (!this.redrive?.looks.due) return;

		const { route, looks } = this.redrive;

		looks.ended(await this.pulled(route));
	}

	private async pulled(route: NatsRoute): Promise<PullOutcome> {
		const pulledAtMs = this.clock.monotonicNow();
		let outcome: PullOutcome = "empty";

		try {
			this.pull = route.pull(this.slots.free);
			for await (const msg of this.pull) {
				outcome = "delivered";
				this.slots.run(route.delivered(msg, pulledAtMs), this.deliver);
			}
		} catch (cause) {
			if (this.connection.reconnecting) return outcome;

			this.pullFailed(route, cause);

			return "failed";
		}

		return outcome;
	}

	private pullFailed(route: NatsRoute, cause: unknown): void {
		switch (classifyPullError(cause)) {
			case "lost":
				this.end("lost", new TopologyLostError({ lost: ["messages"], cause }));
				return;
			case "permission":
				this.end("permission", cause);
				return;
			case "permanent":
				this.end("failed", cause);
				return;
			case "transient":
				void this.explain(route, cause);
				return;
		}
	}

	private async pause(delayMs: number): Promise<void> {
		const cancel = this.clock.after(delayMs, () => this.wake());

		await this.untilWoken();

		cancel();
	}

	private async untilWoken(): Promise<void> {
		if (this.stopping) return;

		const woken = Promise.withResolvers<void>();
		const unwatch = this.connection.onChange(woken.resolve);

		this.wake = woken.resolve;

		await woken.promise;

		unwatch();
	}

	private unwatch(): void {
		for (const unwatch of this.watches) unwatch();
	}

	private end(reason: ConsumerFailureReason, cause: unknown): void {
		if (this.stopping) return;

		this.stopping = true;
		this.wake();
		this.pull?.stop();
		this.unwatch();

		this.owner.fail(reason, cause);
	}

	private async explain(route: NatsRoute, cause: unknown): Promise<void> {
		const loss = await route.maybeLoss();
		if (this.stopping) return;

		if (loss === undefined) {
			this.owner.readFailed(cause);
		} else {
			this.end("lost", loss);
		}
	}

	private async endIfGone(route: NatsRoute): Promise<void> {
		if (this.stopping || !this.connection.connected) return;

		const loss = await route.maybeLoss();

		if (loss !== undefined) this.end("lost", loss);
	}
}
