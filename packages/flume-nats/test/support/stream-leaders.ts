import { Clock } from "@joaofnds/flume";
import {
	NatsCluster,
	NatsClusterServer,
	pollUntil,
} from "@joaofnds/flume-test-support";
import { JetStreamManager } from "@nats-io/jetstream";
import { NatsConnection, TimeoutError } from "@nats-io/transport-node";

/** How long the cluster may take to elect new leaders, one of its servers missing. An election took 5 to 13 s on this cluster when measured. */
const ELECTED_WITHIN_MS = 20_000;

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

	/** Has the stream's leader lead every consumer of the stream too, and returns that server. */
	async gather(): Promise<NatsClusterServer> {
		const info = await this.manager.streams.info(this.stream);
		const leader = clusterServer(info.cluster?.leader);

		for (const consumer of await this.manager.consumers
			.list(this.stream)
			.next())
			if (consumer.cluster?.leader !== leader)
				await this.stepDown(consumer.name, leader);

		await pollUntil(
			"the stream's leader leads each of its consumers",
			async () => (await this.current()).every((server) => server === leader),
			ELECTED_WITHIN_MS,
			this.clock,
		);
		return leader;
	}

	/** Returns once the stream and each of its consumers are led by a server other than `lost`. */
	async electedWithout(lost: NatsClusterServer): Promise<void> {
		await pollUntil(
			"the stream and its consumers elect new leaders",
			async () =>
				(await this.current()).every(
					(server) => server !== undefined && server !== lost,
				),
			ELECTED_WITHIN_MS,
			this.clock,
		);
	}

	/** The server leading the stream, then each server leading one of its consumers. */
	private async current(): Promise<(string | undefined)[]> {
		const info = await answered(() => this.manager.streams.info(this.stream));
		const consumers =
			(await answered(() => this.manager.consumers.list(this.stream).next())) ??
			[];
		return [
			info?.cluster?.leader,
			...consumers.map((consumer) => consumer.cluster?.leader),
		];
	}

	/** Asks the consumer's leader to hand its leadership to `preferred`, as an operator's step-down does. */
	private async stepDown(
		consumer: string,
		preferred: NatsClusterServer,
	): Promise<void> {
		const reply = (
			await this.connection.request(
				`$JS.API.CONSUMER.LEADER.STEPDOWN.${this.stream}.${consumer}`,
				JSON.stringify({ placement: { preferred } }),
			)
		).json<StepDownReply>();
		if (reply.success !== true)
			throw new Error(
				`${consumer} did not step down: ${reply.error?.description}`,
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

/** What `read` returns, or `undefined` while the cluster has no leader to answer it. */
async function answered<T>(read: () => Promise<T>): Promise<T | undefined> {
	try {
		return await read();
	} catch (error) {
		if (error instanceof TimeoutError) return undefined;
		throw error;
	}
}
