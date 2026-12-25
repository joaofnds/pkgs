import { Clock } from "@joaofnds/flume";
import {
	NatsCluster,
	NatsClusterServer,
	pollUntil,
} from "@joaofnds/flume-test-support";
import { ApiError, JetStreamApiError } from "@nats-io/jetstream";
import { TimeoutError } from "@nats-io/transport-node";
import { ConsumerListIncompleteError } from "../../src/consumer-list-incomplete-error";
import { isApiError } from "../../src/is-api-error";
import { listedConsumers } from "../../src/listed-consumers";
import { JetStreamInspector } from "./jetstream-inspector";

const ELECTED_WITHIN_MS = 20_000;

const SYSTEM_TEMPORARILY_UNAVAILABLE = 10008;

interface StepDownReply {
	readonly error?: ApiError;
}

export class StreamLeaders {
	constructor(
		private readonly inspector: JetStreamInspector,
		private readonly stream: string,
		private readonly clock: Clock,
	) {}

	async streamLeader(): Promise<NatsClusterServer> {
		const info = await this.inspector.manager.streams.info(this.stream);
		return clusterServer(info.cluster?.leader);
	}

	async moveStream(server: NatsClusterServer): Promise<void> {
		await this.move({
			api: `STREAM.LEADER.STEPDOWN.${this.stream}`,
			server,
			maybeLeader: async () => {
				const info = await this.inspector.manager.streams.info(this.stream);
				return info.cluster?.leader;
			},
		});
	}

	async moveConsumer(
		consumer: string,
		server: NatsClusterServer,
	): Promise<void> {
		await this.move({
			api: `CONSUMER.LEADER.STEPDOWN.${this.stream}.${consumer}`,
			server,
			maybeLeader: async () => {
				const info = await this.inspector.manager.consumers.info(
					this.stream,
					consumer,
				);
				return info.cluster?.leader;
			},
		});
	}

	async gather(): Promise<NatsClusterServer> {
		const leader = await this.streamLeader();
		const consumers = await listedConsumers(
			this.inspector.connection,
			this.stream,
		);

		for (const consumer of consumers) {
			await this.moveConsumer(consumer.name, leader);
		}

		return leader;
	}

	elected(): Promise<void> {
		return this.ledBy(() => true);
	}

	electedWithout(lost: NatsClusterServer): Promise<void> {
		return this.ledBy((server) => server !== lost);
	}

	private ledBy(eligible: (server: string) => boolean): Promise<void> {
		return pollUntil(
			"the stream and its consumers elect new leaders",
			async () => {
				const leaders = await this.maybeLeaders();
				return leaders.every(
					(server) => server !== undefined && eligible(server),
				);
			},
			ELECTED_WITHIN_MS,
			this.clock,
		);
	}

	private async maybeLeaders(): Promise<(string | undefined)[]> {
		const info = await maybeAnswered(() =>
			this.inspector.manager.streams.info(this.stream),
		);
		const consumers = await maybeAnswered(() =>
			listedConsumers(this.inspector.connection, this.stream),
		);
		if (consumers === undefined) return [undefined];

		return [
			info?.cluster?.leader,
			...consumers.map((consumer) => consumer.cluster?.leader),
		];
	}

	private async move({
		api,
		server,
		maybeLeader,
	}: {
		readonly api: string;
		readonly server: NatsClusterServer;
		readonly maybeLeader: () => Promise<string | undefined>;
	}): Promise<void> {
		await pollUntil(
			`${server} leads after ${api}`,
			async () => {
				const leader = await maybeAnswered(maybeLeader);
				if (leader === server) return true;

				// Another server can win the election, and it keeps the lead unless asked again.
				if (leader !== undefined) {
					await maybeAnswered(() => this.handOver(api, server));
				}

				return false;
			},
			ELECTED_WITHIN_MS,
			this.clock,
		);
	}

	private async handOver(
		api: string,
		server: NatsClusterServer,
	): Promise<void> {
		const response = await this.inspector.connection.request(
			`$JS.API.${api}`,
			JSON.stringify({ placement: { preferred: server } }),
		);
		const reply = response.json<StepDownReply>();
		if (reply.error) throw new JetStreamApiError(reply.error);
	}
}

function clusterServer(leader: string | undefined): NatsClusterServer {
	const server = NatsCluster.servers.find((name) => name === leader);
	if (server === undefined) {
		throw new Error(
			`the stream's leader is ${leader}, not one of ${NatsCluster.servers.join(", ")}`,
		);
	}

	return server;
}

async function maybeAnswered<T>(
	read: () => Promise<T>,
): Promise<T | undefined> {
	try {
		return await read();
	} catch (error) {
		if (
			error instanceof TimeoutError ||
			error instanceof ConsumerListIncompleteError ||
			isApiError(error, SYSTEM_TEMPORARILY_UNAVAILABLE)
		) {
			return undefined;
		}

		throw error;
	}
}
