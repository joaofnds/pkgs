import { DeliveryMode, EventId, Flume, Topic } from "@joaofnds/flume";
import {
	Broker,
	BrokerSetting,
	PositionResource,
	PresentPosition,
	PresentTopic,
} from "@joaofnds/flume/adapter";

import { BrokerServer } from "../profile";
import { ConditionWait } from "../wait";
import { CaseNames, NAMESPACE, SubscriptionOptions } from "./case-names";
import { DirectBrokers } from "./direct-brokers";

export class BrokerResources {
	private readonly server: BrokerServer;
	private readonly direct: DirectBrokers;
	private readonly names: CaseNames;
	private readonly wait: ConditionWait;

	constructor(props: {
		readonly server: BrokerServer;
		readonly direct: DirectBrokers;
		readonly names: CaseNames;
		readonly wait: ConditionWait;
	}) {
		this.server = props.server;
		this.direct = props.direct;
		this.names = props.names;
		this.wait = props.wait;
	}

	async serverTime(): Promise<number> {
		const broker = await this.direct.broker();
		return broker.topology.serverTime();
	}

	async createUnrecorded(
		name: string,
		options?: SubscriptionOptions,
	): Promise<void> {
		const broker = await this.direct.broker();

		await broker.topology.createTopic(this.names.topicDeclaration);
		await broker.topology.createPosition(
			this.names.subscription(name, options),
			"new",
		);
	}

	async createTopic(): Promise<PresentTopic> {
		const broker = await this.direct.broker();
		return broker.topology.createTopic(this.names.topicDeclaration);
	}

	async createPosition(name: string): Promise<PresentPosition> {
		const broker = await this.direct.broker();
		return broker.topology.createPosition(this.names.subscription(name), "new");
	}

	async inspectPosition(name: string): Promise<PositionResource> {
		const broker = await this.direct.broker();
		return broker.topology.inspectPosition(this.names.subscription(name));
	}

	createDriftedTopic(): Promise<readonly BrokerSetting[]> {
		return this.server.createDriftedTopic(this.names.topic);
	}

	deleteTopic(): Promise<void> {
		return this.server.deleteTopic(this.names.topic);
	}

	topicPresent(): Promise<boolean> {
		return this.server.topicHeld(this.names.topic);
	}

	topicLength(topic = this.names.topic.name): Promise<number> {
		return this.server.topicLength(new Topic(topic));
	}

	async reportedTopicLength(): Promise<number> {
		const broker = await this.direct.broker();
		return broker.topology.topicLength(this.names.topic);
	}

	topicLengthReaching(
		length: number,
		{
			topic = this.names.topic.name,
			...options
		}: {
			readonly afterMs?: number;
			readonly topic?: string;
		} = {},
	): Promise<void> {
		return this.wait.poll(
			topic === this.names.topic.name
				? `the topic holds ${length} messages`
				: `the topic ${topic} holds ${length} messages`,
			async () => {
				const stored = await this.topicLength(topic);
				return stored === length;
			},
			options,
		);
	}

	async publish(body: Uint8Array): Promise<void> {
		const broker = await this.direct.broker();

		await broker.topology.createTopic(this.names.topicDeclaration);
		await this.publishThrough(broker, body);
	}

	publishThrough(broker: Broker, body: Uint8Array): Promise<void> {
		return broker.publish(
			this.names.topic,
			body,
			new EventId({ producer: NAMESPACE, value: this.server.random.id() }),
		);
	}

	deletePosition(name: string): Promise<void> {
		return this.server.deletePosition(this.names.subscription(name));
	}

	positionParts(name: string): Promise<readonly string[]> {
		return this.server.positionParts(this.names.subscription(name));
	}

	async positionPresent(name: string): Promise<boolean> {
		const position = await this.inspectPosition(name);
		return position.kind === "present";
	}

	deleteInstancePosition(name: string, app: Flume): Promise<void> {
		return this.server.deleteInstancePosition(
			this.names.subscription(name, { delivery: DeliveryMode.Broadcast }),
			app.instanceId,
		);
	}

	instancePositionRemoved(name: string, app: Flume): Promise<boolean> {
		return this.server.instancePositionRemoved(
			this.names.subscription(name, { delivery: DeliveryMode.Broadcast }),
			app.instanceId,
		);
	}

	nothingPending(name: string): Promise<void> {
		return this.wait.poll(
			`the broker holds no delivery of ${name} pending`,
			async () => {
				const pending = await this.server.pendingDeliveries(
					this.names.subscription(name),
				);
				return pending === 0;
			},
		);
	}
}
