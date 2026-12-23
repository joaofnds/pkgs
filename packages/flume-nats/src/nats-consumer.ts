import {
	Clock,
	ConsumerFailureReason,
	ConsumerLifetime,
	ConsumerTerms,
	DeliveredMessage,
	DeliveryMode,
	DeliverySlots,
	FlumeInstance,
	PreparedConsumer,
	Subscription,
	TopologyLostError,
} from "@joaofnds/flume";
import { LossReportingPublisher } from "./loss-reporting-publisher";
import { NatsConnectionState } from "./nats-connection-state";
import { ParkingPublisher } from "./nats-delivered-message";
import { NatsRoute, RouteContext } from "./nats-route";
import { classifyPullError, PullEnding } from "./pull-failure";
import { Pull, Routes } from "./pull-source";

interface PullFailure {
	readonly cause: unknown;
	readonly ending: PullEnding;
}

export interface NatsConsumerOptions {
	readonly sub: Subscription;
	readonly terms: ConsumerTerms;
	readonly deliver: (msg: DeliveredMessage) => Promise<void>;
	readonly routes: Routes;
	readonly connection: NatsConnectionState;
	readonly instance: FlumeInstance;
	readonly flush: () => Promise<void>;
	readonly parking: ParkingPublisher;
	readonly deletePosition: () => Promise<void>;
}

export class NatsConsumer implements PreparedConsumer {
	private readonly owner = new ConsumerLifetime("starting");
	readonly lifetime = this.owner.observation;
	private readonly topic: NatsRoute;
	private readonly redrive?: NatsRoute;
	private readonly slots: DeliverySlots;
	private wake = () => {};
	private pull?: Pull;
	private reading?: Promise<void>;
	private stopping = false;
	private unwatch: (() => void)[] = [];

	private readonly sub: Subscription;
	private readonly deliver: (msg: DeliveredMessage) => Promise<void>;
	private readonly connection: NatsConnectionState;
	private readonly clock: Clock;
	private readonly flush: () => Promise<void>;
	private readonly deletePosition: () => Promise<void>;

	constructor(options: NatsConsumerOptions) {
		const { sub, terms, routes, connection, instance } = options;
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
		this.slots = new DeliverySlots(sub.slots);
		this.deliver = options.deliver;
		this.connection = connection;
		this.clock = instance.clock;
		this.flush = options.flush;
		this.deletePosition = options.deletePosition;
		this.topic = new NatsRoute("topic", routes.topic, context);
		if (routes.redrive)
			this.redrive = new NatsRoute("redrive", routes.redrive, context);
	}

	async activate(): Promise<void> {
		this.unwatch = [
			this.connection.onPublishDenied((denial) => {
				if (this.needs(denial.subject)) this.end("failed", denial);
			}),
			this.connection.onChange(() => {
				if (!this.connection.connected) this.pull?.stop();
			}),
		];

		this.owner.run();
		this.reading = this.read();
	}

	async stop(): Promise<void> {
		this.halt();

		await this.reading;
		await this.tidyOnServer(this.flush);
		await this.slots.settled();

		if (this.sub.delivery === DeliveryMode.Broadcast)
			await this.tidyOnServer(this.deletePosition);

		this.owner.stop();
	}

	private needs(subject: string): boolean {
		return [this.topic, this.redrive].some((route) => route?.needs(subject));
	}

	private async tidyOnServer(step: () => Promise<void>): Promise<void> {
		if (!this.connection.connected) return;

		try {
			await step();
		} catch (cause) {
			this.owner.readFailed(cause);
		}
	}

	private async read(): Promise<void> {
		while (!this.stopping) {
			if (this.connection.reconnecting) {
				await this.pause();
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
			)
				continue;

			if (await this.pulled(this.topic)) this.topic.backoff.succeeded();
			else await this.pause(this.topic.backoff.failed());
		}
	}

	private async pullRedriven(): Promise<void> {
		const { redrive } = this;
		if (redrive === undefined || redrive.backoff.waiting) return;

		if (await this.pulled(redrive)) redrive.backoff.succeeded();
		else redrive.backoff.failed();
	}

	private async pulled(route: NatsRoute): Promise<boolean> {
		const failure = await this.pullOnce(route, this.slots.free);
		if (failure === undefined) return true;

		const { ending, cause } = failure;
		if (ending === "lost")
			this.end("lost", new TopologyLostError({ lost: ["messages"], cause }));
		else if (ending === "failed") this.end("failed", cause);
		else void this.explain(route, cause);

		return false;
	}

	private async pause(delayMs?: number): Promise<void> {
		if (this.stopping) return;

		const woken = Promise.withResolvers<void>();

		this.wake = woken.resolve;

		const unwatch = this.connection.onChange(woken.resolve);
		const cancel =
			delayMs === undefined
				? () => {}
				: this.clock.after(delayMs, woken.resolve);

		await woken.promise;

		cancel();
		unwatch();
	}

	private halt(): void {
		this.stopping = true;
		this.wake();

		for (const unwatch of this.unwatch) unwatch();

		this.pull?.stop();
	}

	private end(reason: ConsumerFailureReason, cause: unknown): void {
		if (this.stopping) return;

		this.halt();
		this.owner.fail(reason, cause);
	}

	private async pullOnce(
		route: NatsRoute,
		batch: number,
	): Promise<PullFailure | undefined> {
		const pulledAtMs = this.clock.monotonicNow();

		try {
			this.pull = route.pull(batch);

			for await (const msg of this.pull)
				this.slots.run(route.delivered(msg, pulledAtMs), this.deliver);

			return undefined;
		} catch (cause) {
			if (this.connection.reconnecting) return undefined;

			return { cause, ending: classifyPullError(cause) };
		}
	}

	private async explain(route: NatsRoute, cause: unknown): Promise<void> {
		const loss = await route.loss();
		if (this.stopping) return;

		if (loss === undefined) this.owner.readFailed(cause);
		else this.end("lost", loss);
	}

	private async endIfGone(route: NatsRoute): Promise<void> {
		if (this.stopping || !this.connection.connected) return;

		const loss = await route.loss();

		if (loss !== undefined) this.end("lost", loss);
	}
}
