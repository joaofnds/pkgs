import {
	ParkedExpiry,
	SubscriptionAddress,
	SweptGap,
	Topic,
	TopicSweep,
} from "@joaofnds/flume";
import {
	expiryIncrement,
	GapIncrement,
	gapIncrement,
} from "./gap-totals-store";
import { RedisConnection } from "./redis-connection";
import {
	gapsKey,
	subscriptionOfGroup,
	sweepIntentKey,
	topicStreamKey,
} from "./redis-keys";
import { subscriptionOfPosition } from "./redis-position";
import { serverTimeMs } from "./server-time";
import { groupsOf } from "./stream-groups";
import { runUntilCommitted, SweepTransactions } from "./sweep-transactions";

const INTENTS_SETTLED = 100;

/** A trim whose removals the totals have yet to count. */
export interface SweepIntent {
	readonly topic: Topic;
	readonly id: string;
}

export interface IntentLosses<Loss> {
	readonly find: (connection: RedisConnection) => Promise<readonly Loss[]>;
	readonly increment: (loss: Loss) => GapIncrement;
}

interface IntentEntry {
	readonly id: string;
	readonly message: { readonly park?: string };
}

/**
 * A sweep writes an intent in the transaction that trims a stream and removes
 * it in the one that counts what the trim took, so an intent left behind marks
 * a trim whose sweep died between the two.
 */
export class SweepIntents {
	constructor(
		private readonly control: RedisConnection,
		private readonly transactions: SweepTransactions,
	) {}

	/** Adds the losses to the totals and removes the intent in one transaction, and returns none once another sweep settled the intent. A write to the intent stream after the watch aborts the section, which then reads the intent again, so another sweep's intent costs no count. */
	settle<Loss>(
		{ topic, id }: SweepIntent,
		{ find, increment }: IntentLosses<Loss>,
	): Promise<readonly Loss[]> {
		const intents = sweepIntentKey(topic);

		return runUntilCommitted(this.transactions, async (connection) => {
			await connection.watch(intents);
			const standing = await connection.xRange(intents, id, id);
			if ((standing ?? []).length === 0) return [];

			const losses = await find(connection);
			const transaction = connection.multi();

			for (const { field, count } of losses.map(increment))
				transaction.hIncrBy(gapsKey(topic), field, count);
			transaction.xDel(intents, id);
			await transaction.exec();

			return losses;
		});
	}

	/** An intent older than twice the period belongs to a sweep that died between its trim and its count. Its id carries the server time it was written at. */
	async settleDead(sweep: TopicSweep): Promise<void> {
		const { topic, periodMs, signal } = sweep;
		const now = await serverTimeMs(this.control);
		const deadBefore = `(${now - 2 * periodMs}-0`;

		while (!signal.aborted) {
			const entries = await this.control.xRange(
				sweepIntentKey(topic),
				"-",
				deadBefore,
				{ COUNT: INTENTS_SETTLED },
			);
			const intents = entries ?? [];

			for (const intent of intents) await this.settleEntry(intent, sweep);
			if (intents.length < INTENTS_SETTLED) return;
		}
	}

	private settleEntry(
		{ id, message: { park } }: IntentEntry,
		sweep: TopicSweep,
	): Promise<void> {
		const intent = { topic: sweep.topic, id };

		return park === undefined
			? this.settleTopicTrim(intent, sweep)
			: this.settleParkingTrim(intent, { group: park, sweep });
	}

	private async settleTopicTrim(
		intent: SweepIntent,
		{ topic, counted }: TopicSweep,
	): Promise<void> {
		const gaps = await this.settle(intent, {
			find: (connection) => unknownGaps(connection, topic),
			increment: gapIncrement,
		});

		for (const gap of gaps) counted(gap);
	}

	private async settleParkingTrim(
		intent: SweepIntent,
		{ group, sweep }: { readonly group: string; readonly sweep: TopicSweep },
	): Promise<void> {
		const expiries = await this.settle(intent, {
			find: async () => unknownExpiries(sweep.topic, group),
			increment: expiryIncrement,
		});

		for (const expiry of expiries) sweep.expired(expiry);
	}
}

function unknownExpiries(topic: Topic, group: string): readonly ParkedExpiry[] {
	const subscription = subscriptionOfGroup(topic, group);

	return subscription === undefined
		? []
		: [{ subscription, count: 1, bound: "unknown" }];
}

/** One gap of unknown size for each subscription that reads the topic. */
async function unknownGaps(
	connection: RedisConnection,
	topic: Topic,
): Promise<readonly SweptGap[]> {
	const groups = await groupsOf(connection, topicStreamKey(topic));
	const subscriptions = new Map<string, SubscriptionAddress>();

	for (const { name } of groups) {
		const subscription = subscriptionOfPosition(topic, String(name));
		if (subscription !== undefined)
			subscriptions.set(subscription.key(), subscription);
	}

	return [...subscriptions.values()].map((subscription) => ({
		subscription,
		cause: "unknown",
		count: 1,
		bound: "unknown",
	}));
}
