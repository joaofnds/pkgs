import { Topic } from "@joaofnds/flume";

import { topicStreamKey } from "../../src/redis-keys";
import { RedisClient } from "./redis-client";

export class CacheGroups {
	constructor(private readonly client: RedisClient) {}

	nameOf(instanceId: string): string {
		return `billing:refresh-cache:b:${instanceId}`;
	}

	async names(topic: Topic): Promise<string[]> {
		const groups = await this.client.xInfoGroups(topicStreamKey(topic));
		return groups.map(({ name }) => String(name)).sort();
	}

	async leaveUnread(topic: Topic, instanceId: string): Promise<string> {
		const group = this.nameOf(instanceId);

		await this.client.xGroupCreate(topicStreamKey(topic), group, "$");

		return group;
	}

	async leaveRead(topic: Topic, instanceId: string): Promise<string> {
		const group = await this.leaveUnread(topic, instanceId);

		await this.client.xReadGroup(group, instanceId, {
			key: topicStreamKey(topic),
			id: ">",
		});

		return group;
	}
}
