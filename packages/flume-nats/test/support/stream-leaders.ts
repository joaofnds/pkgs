import { Clock } from "@joaofnds/flume";
import {
	NatsCluster,
	NatsClusterServer,
	pollUntil,
} from "@joaofnds/flume-test-support";
import { JetStreamManager } from "@nats-io/jetstream";
import { NatsConnection, TimeoutError } from "@nats-io/transport-node";
import { ConsumerListIncompleteError } from "../../src/consumer-list-incomplete-error";
import { isApiError } from "../../src/jetstream-answers";
import { listedConsumers } from "../../src/listed-consumers";

/** How long the cluster may take to elect new leaders, one of its servers missing. An election took 5 to 13 s on this cluster when measured. */
const ELECTED_WITHIN_MS = 20_000;

/** The answer of a server that knows no leader for what the request names. */
const SYSTEM_TEMPORARILY_UNAVAILABLE = 10008;

interface StepDownReply {
	readonly success?: boolean;
	readonly error?: { readonly description: string };
}

/** The cluster servers leading a stream and each of its consumers. */
export class StreamLeaders {
	private readonly connection: NatsConnection;
	private readonly manager: JetStreamManager;
	private readonly stream: string;
	private readonly clock: Clock;

	constructor(props: {
		readonly connection: NatsConnection;
		readonly manager: JetStreamManager;
		readonly stream: string;
		readonly clock: Clock;
	}) {
		this.connection = props.connection;
		this.manager = props.manager;
		this.stream = props.stream;
		this.clock = props.clock;
	}

	async streamLeader(): Promise<NatsClusterServer> {
		const info = await this.manager.streams.info(this.stream);
		return clusterServer(info.cluster?.leader);
	}

	/** Has `server` lead the stream. */
	async moveStream(server: NatsClusterServer): Promise<void> {
		await this.move({
			api: `STREAM.LEADER.STEPDOWN.${this.stream}`,
			server,
			leader: async () => {
				const info = await this.manager.streams.info(this.stream);
				return info.cluster?.leader;
			},
		});
	}

	/** Has `server` lead the consumer. */
	async moveConsumer(
		consumer: string,
		server: NatsClusterServer,
	): Promise<void> {
		await this.move({
			api: `CONSUMER.LEADER.STEPDOWN.${this.stream}.${consumer}`,
			server,
			leader: async () => {
				const info = await this.manager.consumers.info(this.stream, consumer);
				return info.cluster?.leader;
			},
		});
	}

	/** Has the stream's leader lead every consumer of the stream too, and returns that server. */
	async gather(): Promise<NatsClusterServer> {
		const leader = await this.streamLeader();
		for (const { name } of await listedConsumers(this.connection, this.stream))
			await this.moveConsumer(name, leader);

		return leader;
	}

	/** Returns once the stream and each of its consumers have a leader. */
	elected(): Promise<void> {
		return this.ledBy(() => true);
	}

	/** Returns once the stream and each of its consumers are led by a server other than `lost`. */
	electedWithout(lost: NatsClusterServer): Promise<void> {
		return this.ledBy((server) => server !== lost);
	}

	private ledBy(eligible: (server: string) => boolean): Promise<void> {
		return pollUntil(
			"the stream and its consumers elect new leaders",
			async () =>
				(await this.current()).every(
					(server) => server !== undefined && eligible(server),
				),
			ELECTED_WITHIN_MS,
			this.clock,
		);
	}

	/** The server leading the stream, then each server leading one of its consumers. */
	private async current(): Promise<(string | undefined)[]> {
		const info = await answered(() => this.manager.streams.info(this.stream));
		const consumers = await answered(() =>
			listedConsumers(this.connection, this.stream),
		);
		if (consumers === undefined) return [undefined];

		return [
			info?.cluster?.leader,
			...consumers.map((consumer) => consumer.cluster?.leader),
		];
	}

	/** Asks the leader `leader` reads to hand its leadership to `server`, as an operator's step-down does, and returns once it has. */
	private async move({
		api,
		server,
		leader,
	}: {
		readonly api: string;
		readonly server: NatsClusterServer;
		readonly leader: () => Promise<string | undefined>;
	}): Promise<void> {
		if ((await leader()) === server) return;

		const reply = (
			await this.connection.request(
				`$JS.API.${api}`,
				JSON.stringify({ placement: { preferred: server } }),
			)
		).json<StepDownReply>();
		if (reply.success !== true)
			throw new Error(`${api} was refused: ${reply.error?.description}`);

		await pollUntil(
			`${server} leads after ${api}`,
			async () => (await answered(leader)) === server,
			ELECTED_WITHIN_MS,
			this.clock,
		);
	}
}

/** The cluster server `leader` names. */
function clusterServer(leader: string | undefined): NatsClusterServer {
	const server = NatsCluster.servers.find((name) => name === leader);
	if (server === undefined)
		throw new Error(
			`the stream's leader is ${leader}, not one of ${NatsCluster.servers.join(", ")}`,
		);

	return server;
}

/** What `read` returns, or `undefined` while a stream or a consumer it reads has no leader to answer it. */
async function answered<T>(read: () => Promise<T>): Promise<T | undefined> {
	try {
		return await read();
	} catch (error) {
		if (
			error instanceof TimeoutError ||
			error instanceof ConsumerListIncompleteError ||
			isApiError(error, SYSTEM_TEMPORARILY_UNAVAILABLE)
		)
			return undefined;
		throw error;
	}
}
