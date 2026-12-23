import { SystemClock } from "@joaofnds/flume";
import { FakeRandom } from "@joaofnds/flume/testing";
import { cutOff, FaultProxy, reconnected } from "@joaofnds/flume-test-support";
import { RedisConnection } from "../../src/redis-connection";
import { RedisRetentionSweep } from "../../src/redis-retention-sweep";
import { RedisTopologyStore } from "../../src/redis-topology-store";
import { RedisTransactions } from "../../src/redis-transactions";
import { brokerUrl } from "../broker-url";
import { diesAfterFirstTrim } from "./dies-after-first-trim";
import { HeldCommands } from "./held-commands";
import { InspectedServer } from "./inspected-server";
import { OpenedConnections } from "./opened-connections";
import { SweepIntents } from "./sweep-intents";
import { SweepRuns } from "./sweep-runs";
import { SweptTopics } from "./swept-topics";

export const SWEEP_INSTANCE_ID = "sweep-test-instance";

const SENT_BY_CHUNKS_ALONE = "XTRIM";
const systemClock = new SystemClock();
const SWEEPING_INSTANCE = {
	id: SWEEP_INSTANCE_ID,
	clock: systemClock,
	random: new FakeRandom(0),
};

export class SweepHarness {
	readonly server: InspectedServer;
	readonly control: RedisConnection;
	readonly transaction: RedisConnection;
	readonly proxied: RedisConnection;
	readonly proxy: FaultProxy;
	readonly retention: RedisRetentionSweep;
	readonly heldSweep: RedisRetentionSweep;
	readonly chunks: HeldCommands;
	readonly sweeps: SweepRuns;
	readonly topology: RedisTopologyStore;
	readonly topics: SweptTopics;
	readonly intents: SweepIntents;
	private readonly connections: OpenedConnections;

	private constructor(props: {
		readonly server: InspectedServer;
		readonly control: RedisConnection;
		readonly transaction: RedisConnection;
		readonly proxied: RedisConnection;
		readonly proxy: FaultProxy;
		readonly connections: OpenedConnections;
	}) {
		this.server = props.server;
		this.control = props.control;
		this.transaction = props.transaction;
		this.proxied = props.proxied;
		this.proxy = props.proxy;
		this.connections = props.connections;
		this.retention = this.sweepOver();
		this.heldSweep = this.sweepOver({ transaction: this.proxied });
		this.chunks = new HeldCommands(this.proxy, SENT_BY_CHUNKS_ALONE);
		this.sweeps = new SweepRuns(this.retention);
		this.topology = new RedisTopologyStore(
			this.control,
			new RedisTransactions(this.transaction, SWEEPING_INSTANCE),
			SWEEP_INSTANCE_ID,
		);
		this.topics = new SweptTopics(this.server);
		this.intents = new SweepIntents(this.server);
	}

	static async setup(): Promise<SweepHarness> {
		const proxy = await FaultProxy.start(brokerUrl());
		const connections = new OpenedConnections();
		const [server, control, transaction, proxied] = await Promise.all([
			InspectedServer.connect(),
			connections.open("sweep-test"),
			connections.open("sweep-test-transaction"),
			connections.open("sweep-test-held", proxy.url),
		]);

		return new SweepHarness({
			server,
			control,
			transaction,
			proxied,
			proxy,
			connections,
		});
	}

	sweepOver({
		control = this.control,
		transaction = this.transaction,
	}: {
		readonly control?: RedisConnection;
		readonly transaction?: RedisConnection;
	} = {}): RedisRetentionSweep {
		return new RedisRetentionSweep(
			control,
			new RedisTransactions(transaction, SWEEPING_INSTANCE),
			SWEEPING_INSTANCE,
		);
	}

	dyingSweep(): RedisRetentionSweep {
		return new RedisRetentionSweep(
			this.control,
			diesAfterFirstTrim(
				new RedisTransactions(this.transaction, SWEEPING_INSTANCE),
			),
			SWEEPING_INSTANCE,
		);
	}

	dropProxied(): Promise<void> {
		return cutOff(this.proxy, () => this.proxied.isReady, systemClock);
	}

	restoreProxied(): Promise<void> {
		return reconnected(this.proxy, () => this.proxied.isReady, systemClock);
	}

	async teardown(): Promise<void> {
		await this.connections.close();
		this.server.disconnect();
		this.proxy.close();
	}
}
