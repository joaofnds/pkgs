import { Topic } from "@joaofnds/flume";
import { FaultProxy } from "@joaofnds/flume-test-support";
import { Broker } from "@joaofnds/flume/adapter";

import { topicEntryKey } from "../../src/redis-keys";
import { uniqueTopic } from "./unique-topic";

const ENTRY = new Uint8Array([1]);

export class OccupiedTransactions {
	private readonly proxy: FaultProxy;
	private readonly broker: Broker;
	private readonly topic: Topic;
	private readonly occupying: Promise<unknown>;

	private constructor(props: {
		readonly proxy: FaultProxy;
		readonly broker: Broker;
		readonly topic: Topic;
		readonly occupying: Promise<unknown>;
	}) {
		this.proxy = props.proxy;
		this.broker = props.broker;
		this.topic = props.topic;
		this.occupying = props.occupying;
	}

	static async start(
		proxy: FaultProxy,
		broker: Broker,
	): Promise<OccupiedTransactions> {
		const topic = uniqueTopic();
		const reached = proxy.stallOn(topicEntryKey(topic));
		const occupying = OccupiedTransactions.replaceEntry(broker, topic);
		await reached;

		return new OccupiedTransactions({ proxy, broker, topic, occupying });
	}

	/** Returns once every transaction that was queued has run. */
	async release(): Promise<void> {
		this.proxy.resume();
		await this.occupying;

		await OccupiedTransactions.replaceEntry(this.broker, this.topic);
	}

	private static replaceEntry(broker: Broker, topic: Topic): Promise<unknown> {
		return broker.topology.replaceEntry(
			{ kind: "topic", topic },
			{ current: ENTRY, next: ENTRY },
		);
	}
}
