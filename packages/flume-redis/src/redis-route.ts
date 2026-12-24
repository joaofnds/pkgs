import {
	ConsumerTerms,
	DeliveryMode,
	DeliveryRoute,
	FlumeInstance,
	Subscription,
	TopologyLostError,
} from "@joaofnds/flume";
import { RedisArgument } from "redis";
import { AcknowledgedTrim } from "./acknowledged-trim";
import { RedisConnection, RedisReadingConnection } from "./redis-connection";
import { RedisDeliveredMessage } from "./redis-delivered-message";
import { redriveStreamKey, topicStreamKey } from "./redis-keys";
import { RedisPosition } from "./redis-position";
import { RedisSettlement } from "./redis-settlement";
import { RedisTransactions } from "./redis-transactions";
import { destroyGroup } from "./stream-groups";

export interface RouteContext {
	readonly sub: Subscription;
	readonly position: RedisPosition;
	readonly terms: ConsumerTerms;
	readonly reader: RedisReadingConnection;
	readonly control: RedisConnection;
	readonly transactions: RedisTransactions;
	readonly instance: FlumeInstance;
	readonly stopping: AbortSignal;
	readonly lost: (cause: TopologyLostError) => void;
	readonly failed: (cause: unknown) => void;
	readonly sweepFailed: (cause: unknown) => void;
}

export class RedisRoute {
	private readonly stream: string;
	private readonly group: string;
	private readonly consumer: string;
	private readonly trim?: AcknowledgedTrim;
	private readonly settlement: RedisSettlement;

	constructor(
		private readonly route: DeliveryRoute,
		private readonly context: RouteContext,
	) {
		const { sub, position, terms, control, transactions, instance } = context;

		this.stream =
			route === "topic" ? topicStreamKey(sub.topic) : redriveStreamKey(sub);
		this.group = position.group;
		this.consumer = position.consumer;
		if (route === "redrive" || terms.removesAcknowledged)
			this.trim = new AcknowledgedTrim({
				control,
				topic: sub.topic,
				stream: this.stream,
				withoutGroups: route === "topic" ? "everything" : "nothing",
				instance,
				failed: context.sweepFailed,
			});
		this.settlement = new RedisSettlement({
			sub,
			stream: this.stream,
			position,
			terms,
			control,
			transactions,
			instance,
			acknowledged: () => this.trim?.acknowledged(),
			lost: context.lost,
			failed: context.failed,
		});
	}

	stop(): Promise<void> {
		return this.trim?.stop() ?? Promise.resolve();
	}

	deletePosition(): Promise<void> {
		return destroyGroup(this.context.control, {
			stream: this.stream,
			group: this.group,
		});
	}

	async claim(free: number): Promise<RedisDeliveredMessage[]> {
		const { reader, terms, stopping } = this.context;
		const listed = await reader.xPendingRange(
			this.stream,
			this.group,
			"-",
			"+",
			free,
			{ IDLE: terms.leaseMs },
		);

		stopping.throwIfAborted();

		const claims = await Promise.all(
			listed.map(({ id }) => this.claimEntry(id.toString())),
		);

		return claims.flat();
	}

	async readNew(
		free: number,
		wait: { readonly BLOCK?: number },
	): Promise<RedisDeliveredMessage[]> {
		const { reader, stopping } = this.context;

		stopping.throwIfAborted();

		const reply = await reader.xReadGroup(
			this.group,
			this.consumer,
			{ key: this.stream, id: ">" },
			{ COUNT: free, ...wait },
		);

		return (reply ?? []).flatMap(({ messages }) =>
			messages.map(({ id, message }) =>
				this.message(id.toString(), message, 1),
			),
		);
	}

	/** In a transaction the driver would decode the body as text and corrupt it. */
	private async claimEntry(id: string): Promise<RedisDeliveredMessage[]> {
		const { reader, terms } = this.context;
		const [[claimed], [pending]] = await Promise.all([
			reader.xClaim(this.stream, this.group, this.consumer, terms.leaseMs, id),
			reader.xPendingRange(this.stream, this.group, id, id, 1),
		]);
		if (!claimed || !pending) return [];

		return [this.message(id, claimed.message, pending.deliveriesCounter)];
	}

	private message(
		id: string,
		fields: readonly RedisArgument[],
		deliveryCount: number,
	): RedisDeliveredMessage {
		return RedisDeliveredMessage.read({
			topic: this.context.sub.topic,
			route: this.route,
			id,
			// node-redis types a field's name as text or bytes, though this
			// connection's type mapping makes it bytes.
			fields: fields as readonly Buffer[],
			deliveryCount,
			settlement: this.settlement,
			instanceId:
				this.context.sub.delivery === DeliveryMode.Broadcast
					? this.context.instance.id
					: undefined,
		});
	}
}
