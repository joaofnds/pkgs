import { SystemClock, SystemRandom, Topic } from "@joaofnds/flume";
import { BrokerServer } from "@joaofnds/flume-tck";
import { FaultProxy, holdRedisRepliesFrom } from "@joaofnds/flume-test-support";
import { Subscription } from "@joaofnds/flume/adapter";
import { createClient } from "redis";

import { redisBroker } from "../../src/index";
import { READ_SOCKET_TIMEOUT_MS } from "../../src/redis-connection";
import {
	DEAD_LETTER_FIELD,
	groupName,
	parkingStreamKey,
	topicStreamKey,
} from "../../src/redis-keys";
import { CHECK_INTERVAL_MS } from "../../src/redis-liveness";
import { positionOf } from "../../src/redis-position";
import { brokerUrl } from "../broker-url";
import { documentedPermissions } from "./documented-permissions";
import { positionParts } from "./position-parts";
import { RedisClient } from "./redis-client";
import { ServerUser, serverUser } from "./server-user";
import { streamGroups } from "./stream-groups";
import { writesToAllButParkings } from "./writes-to-all-but-parkings";

export class RedisContractServer implements BrokerServer {
	readonly clock = new SystemClock();
	readonly random = new SystemRandom();
	readonly broker: BrokerServer["broker"];
	readonly deduplicating: BrokerServer["deduplicating"];

	private constructor(
		private readonly inspector: RedisClient,
		private readonly user: ServerUser,
		private readonly opened: AsyncDisposableStack,
	) {
		this.broker = redisBroker({ url: user.url });
		this.deduplicating = redisBroker({ url: user.url, deduplication: true });
	}

	static async open(): Promise<RedisContractServer> {
		await using opening = new AsyncDisposableStack();
		const inspector: RedisClient = createClient({ url: brokerUrl() });

		await inspector.connect();
		opening.defer(() => inspector.close());

		const user = opening.use(
			await serverUser(inspector, documentedPermissions()),
		);

		return new RedisContractServer(inspector, user, opening.move());
	}

	async refusingAcknowledgements() {
		const refused = this.opened.use(
			await serverUser(this.inspector, [...documentedPermissions(), "-xack"]),
		);
		return redisBroker({ url: refused.url });
	}

	async losingADelivery({ topic }: Subscription) {
		const proxy = this.opened.use(await FaultProxy.start(brokerUrl()));
		let lost = false;

		proxy.filterConnections(() =>
			holdRedisRepliesFrom(topicStreamKey(topic), () => {
				if (lost) return false;

				lost = true;

				return true;
			}),
		);

		return {
			broker: redisBroker({ url: proxy.url }),
			readAgainWithinMs: CHECK_INTERVAL_MS + READ_SOCKET_TIMEOUT_MS,
		};
	}

	async createDriftedTopic(topic: Topic) {
		await this.inspector.xAdd(topicStreamKey(topic), "*", {
			created: "elsewhere",
		});
		return [];
	}

	async deleteTopic(topic: Topic): Promise<void> {
		await this.inspector.del(topicStreamKey(topic));
	}

	async deletePosition(subscription: Subscription): Promise<void> {
		await this.inspector.xGroupDestroy(
			topicStreamKey(subscription.topic),
			groupName(subscription),
		);
	}

	async deleteInstancePosition(
		subscription: Subscription,
		instanceId: string,
	): Promise<void> {
		const stream = topicStreamKey(subscription.topic);
		const position = positionOf(subscription, instanceId);

		try {
			await this.inspector.xGroupDestroy(stream, position.group);
		} catch (cause) {
			const existing = await this.inspector.exists(stream);
			if (existing === 1) throw cause;
		}
	}

	async instancePositionRemoved(
		subscription: Subscription,
		instanceId: string,
	): Promise<boolean> {
		const position = positionOf(subscription, instanceId);
		const groups = await streamGroups(
			this.inspector,
			topicStreamKey(subscription.topic),
		);

		return !groups.includes(position.group);
	}

	async topicHeld(topic: Topic): Promise<boolean> {
		const existing = await this.inspector.exists(topicStreamKey(topic));
		return existing === 1;
	}

	topicLength(topic: Topic): Promise<number> {
		return this.inspector.xLen(topicStreamKey(topic));
	}

	positionParts(subscription: Subscription): Promise<readonly string[]> {
		return positionParts(this.inspector, subscription);
	}

	async pendingDeliveries(subscription: Subscription): Promise<number> {
		const summary = await this.inspector.xPending(
			topicStreamKey(subscription.topic),
			groupName(subscription),
		);
		return summary.pending;
	}

	async deleteParking(subscription: Subscription): Promise<void> {
		await this.inspector.del(parkingStreamKey(subscription));
	}

	async refuseParkingWrites({ topic }: Subscription) {
		await this.user.grant(writesToAllButParkings(topic));
		return () => this.user.grant(["resetkeys", ...documentedPermissions()]);
	}

	async storeParkedRecord(
		subscription: Subscription,
		record: Uint8Array,
	): Promise<void> {
		await this.inspector.xAdd(parkingStreamKey(subscription), "*", {
			[DEAD_LETTER_FIELD]: Buffer.from(record),
		});
	}

	close(): Promise<void> {
		return this.opened.disposeAsync();
	}
}
