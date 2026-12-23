import {
	ConsumerTerms,
	DeliveryMode,
	DeliveryRoute,
	FlumeInstance,
	Subscription,
	TopologyLostError,
} from "@joaofnds/flume";
import { AcknowledgedTrim } from "./acknowledged-trim";
import { RedisConnection, RedisReadingConnection } from "./redis-connection";
import { RedisDeliveredMessage } from "./redis-delivered-message";
import { redriveStreamKey, topicStreamKey } from "./redis-keys";
import { RedisPosition } from "./redis-position";
import { RedisSettlement } from "./redis-settlement";
import { RedisTransactions } from "./redis-transactions";

/** What every route of one subscription reads and settles with. */
export interface RouteContext {
	readonly sub: Subscription;
	readonly position: RedisPosition;
	readonly terms: ConsumerTerms;
	readonly reader: RedisReadingConnection;
	readonly control: RedisConnection;
	readonly transactions: RedisTransactions;
	readonly instance: FlumeInstance;
	readonly lost: (cause: TopologyLostError) => void;
	readonly refused: (cause: unknown) => void;
	readonly sweepFailed: (cause: unknown) => void;
}

/**
 * One stream a subscription reads through its group, the topic stream or a
 * competing subscription's redrive stream.
 */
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
			refused: context.refused,
		});
	}

	stop(): Promise<void> {
		return this.trim?.stop() ?? Promise.resolve();
	}

	async deletePosition(): Promise<void> {
		const { control } = this.context;
		try {
			await control.xGroupDestroy(this.stream, this.group);
		} catch (cause) {
			if ((await control.exists(this.stream)) === 1) throw cause;
		}
	}

	async claim(free: number): Promise<RedisDeliveredMessage[]> {
		const { reader, terms } = this.context;
		const listed = await reader.xPendingRange(
			this.stream,
			this.group,
			"-",
			"+",
			free,
			{ IDLE: terms.leaseMs },
		);
		if (listed.length === 0) return [];

		const claimed = await reader.xClaim(
			this.stream,
			this.group,
			this.consumer,
			terms.leaseMs,
			listed.map(({ id }) => id.toString()),
		);
		const claimedFields = new Map(
			claimed.flatMap((entry) =>
				entry === null ? [] : [[entry.id.toString(), entry.message]],
			),
		);

		return listed.flatMap(({ id, deliveriesCounter }) => {
			const fields = claimedFields.get(id.toString());
			if (fields === undefined) return [];

			return [this.message(id.toString(), fields, deliveriesCounter + 1)];
		});
	}

	async readNew(
		free: number,
		wait: { readonly BLOCK?: number },
	): Promise<RedisDeliveredMessage[]> {
		const reply = await this.context.reader.xReadGroup(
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

	private message(
		id: string,
		fields: Record<string, unknown>,
		deliveryCount: number,
	): RedisDeliveredMessage {
		return RedisDeliveredMessage.read({
			topic: this.context.sub.topic,
			route: this.route,
			id,
			fields,
			deliveryCount,
			settlement: this.settlement,
			instanceId:
				this.context.sub.delivery === DeliveryMode.Broadcast
					? this.context.instance.id
					: undefined,
		});
	}
}
