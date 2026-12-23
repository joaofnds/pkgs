import {
	ConsumerConfig,
	ConsumerInfo,
	JetStreamClient,
	JetStreamManager,
	jetstream,
	jetstreamManager,
	StreamConfig,
} from "@nats-io/jetstream";
import {
	ConnectionOptions,
	connect,
	NatsConnection,
} from "@nats-io/transport-node";
import { JetStreamSession } from "../../src/jetstream-session";
import { brokerUrl } from "../broker-url";

export class JetStreamInspector implements JetStreamSession, AsyncDisposable {
	readonly client: JetStreamClient;
	readonly state = { connected: true };

	constructor(
		readonly connection: NatsConnection,
		readonly manager: JetStreamManager,
	) {
		this.client = jetstream(connection);
	}

	static async connect(
		options: ConnectionOptions = {},
	): Promise<JetStreamInspector> {
		const connection = await connect({ servers: brokerUrl(), ...options });

		return new JetStreamInspector(
			connection,
			await jetstreamManager(connection),
		);
	}

	replacing(parts: Partial<JetStreamSession>): JetStreamSession {
		return {
			connection: this.connection,
			manager: this.manager,
			client: this.client,
			state: this.state,
			...parts,
		};
	}

	streamNames(): Promise<string[]> {
		return Array.fromAsync(this.manager.streams.names());
	}

	async streamConfig(stream: string): Promise<StreamConfig> {
		return (await this.manager.streams.info(stream)).config;
	}

	async consumerConfig({
		stream,
		consumer,
	}: {
		readonly stream: string;
		readonly consumer: string;
	}): Promise<ConsumerConfig> {
		return (await this.manager.consumers.info(stream, consumer)).config;
	}

	async consumers(stream: string): Promise<ConsumerInfo[]> {
		return Array.fromAsync(this.manager.consumers.list(stream));
	}

	close(): Promise<void> {
		return this.connection.close();
	}

	[Symbol.asyncDispose](): Promise<void> {
		return this.close();
	}
}
