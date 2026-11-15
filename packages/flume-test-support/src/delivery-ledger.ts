import { setTimeout as sleep } from "node:timers/promises";
import {
	Broker,
	Clock,
	Codec,
	DeliveredMessage,
	DeliveryMode,
	Envelope,
	Event,
	EventHandler,
	Flume,
	Probe,
	SubscribeOptions,
	Subscription,
} from "@joaofnds/flume";
import { LostEventsError } from "./lost-events-error";
import { ReusedKeyError } from "./reused-key-error";
import { UnwatchedTopicError } from "./unwatched-topic-error";

export interface LedgerInstance {
	readonly flume: Flume;
	subscribe(
		topic: string,
		name: string,
		options?: LedgerSubscribeOptions,
	): void;
	emit(topic: string, key: string): Promise<void>;
}

export interface LedgerSubscribeOptions extends SubscribeOptions {
	readonly handler?: EventHandler;
}

interface Emission {
	readonly topic: string;
	readonly key: string;
}

interface Watch {
	readonly topic: string;
	readonly label: string;
	readonly since: number;
	readonly handled: Set<string>;
}

const NOOP_HANDLER: EventHandler = { async handle() {} };

export class DeliveryLedger {
	private readonly emissions: Emission[] = [];
	private readonly watches = new Map<string, Watch>();
	private instances = 0;

	instance(props: {
		namespace: string;
		broker: Broker;
		codec: Codec;
		clock: Clock;
	}): LedgerInstance {
		this.instances += 1;
		const instance = this.instances;
		const flume = new Flume({
			namespace: props.namespace,
			broker: props.broker,
			codec: props.codec,
			clock: props.clock,
			probe: this.deadLetterProbe(instance, props.codec),
		});

		return {
			flume,
			subscribe: (topic, name, options = {}) =>
				this.subscribe(flume, instance, topic, name, options),
			emit: (topic, key) => this.emit(flume, topic, key),
		};
	}

	async verify(options: { readonly within: number }): Promise<void> {
		const deadline = Date.now() + options.within;
		let missing = this.missing();
		while (missing.size > 0 && Date.now() < deadline) {
			await sleep(10);
			missing = this.missing();
		}

		if (missing.size > 0) throw new LostEventsError(missing);
	}

	private subscribe(
		flume: Flume,
		instance: number,
		topic: string,
		name: string,
		options: LedgerSubscribeOptions,
	): void {
		const inner = options.handler ?? NOOP_HANDLER;
		const delivery = options.delivery ?? DeliveryMode.Competing;
		const watch = this.watchFor(
			topic,
			`${flume.namespace}:${name}`,
			delivery,
			instance,
		);

		flume.on(
			topic,
			name,
			{
				async handle(event: Event): Promise<void> {
					await inner.handle(event);
					watch.handled.add(keyOf(event.payload, event.id));
				},
			},
			{ retry: options.retry, delivery, startFrom: options.startFrom },
		);
	}

	private async emit(flume: Flume, topic: string, key: string): Promise<void> {
		const watched = [...this.watches.values()].some((w) => w.topic === topic);
		if (!watched) throw new UnwatchedTopicError(topic);
		const reused = this.emissions.some(
			(e) => e.topic === topic && e.key === key,
		);
		if (reused) throw new ReusedKeyError(topic, key);

		await flume.emit(topic, { ledgerKey: key });
		this.emissions.push({ topic, key });
	}

	private deadLetterProbe(instance: number, codec: Codec): Probe {
		return {
			dispatched() {},
			dispatchFailed() {},
			processed() {},
			failed() {},
			ackFailed() {},
			deadLettered: (sub: Subscription, msg: DeliveredMessage) => {
				const payload = codec.decode(Envelope.parse(msg.body).payload);
				this.watchFor(
					sub.topic.name,
					sub.name,
					sub.delivery,
					instance,
				).handled.add(keyOf(payload, msg.id));
			},
		};
	}

	private watchFor(
		topic: string,
		subscription: string,
		delivery: DeliveryMode,
		instance: number,
	): Watch {
		const broadcast = delivery === DeliveryMode.Broadcast;
		const id = JSON.stringify(
			broadcast ? [topic, subscription, instance] : [topic, subscription],
		);
		const existing = this.watches.get(id);
		if (existing) return existing;

		const label = broadcast
			? `${subscription} on ${topic} at instance ${instance}`
			: `${subscription} on ${topic}`;
		const created: Watch = {
			topic,
			label,
			since: this.emissions.length,
			handled: new Set(),
		};
		this.watches.set(id, created);
		return created;
	}

	private missing(): Map<string, string[]> {
		const missing = new Map<string, string[]>();
		for (const watch of this.watches.values()) {
			const lost = this.emissions
				.slice(watch.since)
				.filter((e) => e.topic === watch.topic && !watch.handled.has(e.key))
				.map((e) => e.key);
			if (lost.length > 0) missing.set(watch.label, lost);
		}
		return missing;
	}
}

function keyOf(payload: unknown, id: string): string {
	if (
		typeof payload === "object" &&
		payload !== null &&
		"ledgerKey" in payload &&
		typeof payload.ledgerKey === "string"
	) {
		return payload.ledgerKey;
	}
	throw new Error(`event ${id} carries no ledger key`);
}
