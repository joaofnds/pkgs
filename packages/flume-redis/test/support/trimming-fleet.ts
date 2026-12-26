import { EventId, Topic } from "@joaofnds/flume";
import { Broker, Subscription } from "@joaofnds/flume/adapter";
import { consumerTerms } from "@joaofnds/flume/adapter/testing";

import { topicStreamKey } from "../../src/redis-keys";
import { InspectedServer } from "./inspected-server";
import { OpenedBrokers } from "./opened-brokers";

export class TrimmingFleet {
	private readonly server: InspectedServer;
	private readonly brokers: OpenedBrokers;
	private readonly topic: Topic;
	private readonly instances: readonly Broker[];

	constructor(props: {
		readonly server: InspectedServer;
		readonly brokers: OpenedBrokers;
		readonly topic: Topic;
		readonly instances: readonly Broker[];
	}) {
		this.server = props.server;
		this.brokers = props.brokers;
		this.topic = props.topic;
		this.instances = props.instances;
	}

	async acknowledgeAll(subscriptions: readonly Subscription[]): Promise<void> {
		for (const broker of this.instances) {
			for (const subscription of subscriptions) {
				await this.brokers.consume(
					broker,
					subscription,
					async (msg) => {
						await msg.ack();
					},
					consumerTerms(subscription, { removesAcknowledged: true }),
				);
			}
		}
	}

	async publishRounds(rounds: number): Promise<void> {
		for (let round = 1; round <= rounds; round += 1) {
			for (const [index, broker] of this.instances.entries()) {
				await broker.publish(
					this.topic,
					new Uint8Array([index]),
					new EventId({ producer: "billing", value: `${round}-${index}` }),
				);
			}
			await this.server.streams.untilEmpty(topicStreamKey(this.topic));
		}
	}
}
