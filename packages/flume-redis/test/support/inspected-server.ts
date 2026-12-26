import { SystemClock, Topic } from "@joaofnds/flume";
import { SubscriptionAddress } from "@joaofnds/flume/adapter";
import { createClient } from "redis";

import { brokerUrl } from "../broker-url";
import { ServerFaults } from "../server-faults";
import { ConsumerGroup } from "./consumer-group";
import { ParkingInspector } from "./parking-inspector";
import { RecordEntryInspector } from "./record-entry-inspector";
import { RedisClient } from "./redis-client";
import { ServerConnections } from "./server-connections";
import { ServerUser, serverUser } from "./server-user";
import { StreamInspector } from "./stream-inspector";

const EVERYTHING = ["~*", "&*", "+@all"];

export class InspectedServer {
	readonly connections: ServerConnections;
	readonly streams: StreamInspector;
	readonly parking: ParkingInspector;
	readonly entries: RecordEntryInspector;
	readonly faults: ServerFaults;

	private constructor(readonly client: RedisClient) {
		const clock = new SystemClock();

		this.connections = new ServerConnections(client, clock);
		this.streams = new StreamInspector(client);
		this.parking = new ParkingInspector(client, this.streams);
		this.entries = new RecordEntryInspector(client);
		this.faults = new ServerFaults(client, clock);
	}

	static async connect(url = brokerUrl()): Promise<InspectedServer> {
		const client: RedisClient = createClient({ url });

		await client.connect();

		return new InspectedServer(client);
	}

	disconnect(): void {
		this.client.destroy();
	}

	async timeMs(): Promise<number> {
		const [seconds, micros] = await this.client.time();
		return Number(seconds) * 1000 + Math.floor(Number(micros) / 1000);
	}

	groupOf(subscription: SubscriptionAddress): ConsumerGroup {
		return ConsumerGroup.onTopic(this.client, subscription);
	}

	redriveGroupOf(subscription: SubscriptionAddress): ConsumerGroup {
		return ConsumerGroup.onRedrive(this.client, subscription);
	}

	async keysOf(topic: Topic): Promise<string[]> {
		const keys: string[] = [];

		for await (const batch of this.client.scanIterator({
			MATCH: `flume:{${topic.name}}:*`,
		})) {
			keys.push(...batch);
		}

		return keys.sort();
	}

	unrestrictedUser(): Promise<ServerUser> {
		return serverUser(this.client, EVERYTHING);
	}

	userWithout(command: string): Promise<ServerUser> {
		return serverUser(this.client, [...EVERYTHING, `-${command}`]);
	}
}
