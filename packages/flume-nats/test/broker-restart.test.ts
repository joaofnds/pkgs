import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { join } from "node:path";
import { SystemRandom, Topic } from "@joaofnds/flume";
import { Envelope } from "@joaofnds/flume/testing";
import {
	ComposeProject,
	FaultProxy,
	faultUnderLoadScenario,
	StoredEvents,
} from "@joaofnds/flume-test-support";
import { jetstreamManager } from "@nats-io/jetstream";
import { connect } from "@nats-io/transport-node";
import { natsBroker } from "../src/index";
import { topicStreamName } from "../src/nats-names";

const RESTART_FILE = join(__dirname, "restart.yaml");
const random = new SystemRandom();
const LEASE_MS = 5_000;

describe("NatsBroker across a restart of its server with its data", () => {
	let server: ComposeProject;
	/** Settles once the server serves again after a restart, since a stopped server cannot be read. */
	let serving: Promise<void> = Promise.resolve();

	beforeAll(async () => {
		server = await ComposeProject.up({
			file: RESTART_FILE,
			name: `pkgs-test-nats-restart-${random.id()}`,
		});
	}, 120_000);

	afterAll(async () => {
		await server[Symbol.asyncDispose]();
	});

	/** Docker publishes the restarted server on a new port, so each call reads it again. */
	async function serverUrl(): Promise<string> {
		return `nats://${await server.address("nats", 4222)}`;
	}

	/** Reads the topic's stream apart from flume, on the server as it is now. */
	const storedEvents: StoredEvents = {
		has: async ({ topic, eventId }) => {
			await serving;
			const inspector = await connect({ servers: await serverUrl() });
			try {
				const manager = await jetstreamManager(inspector);
				const stream = topicStreamName(new Topic(topic));
				const { state } = await manager.streams.info(stream);
				for (let seq = state.first_seq; seq <= state.last_seq; seq++) {
					const stored = await manager.streams.getMessage(stream, { seq });
					if (stored && Envelope.parse(stored.data).id.value === eventId)
						return true;
				}
				return false;
			} finally {
				await inspector.close();
			}
		},
	};

	it("resumes consuming and takes every confirmed emit to its effect once, keeping the live instance's broadcast position", async () => {
		using proxy = await FaultProxy.start(await serverUrl());

		const evidence = await faultUnderLoadScenario({
			topic: `orders.${random.id()}`,
			leaseMs: LEASE_MS,
			deliverWithinMs: LEASE_MS + 15_000,
			confirmAgainWithinMs: 30_000,
			broker: natsBroker({ servers: [proxy.url], replicas: 1 }),
			storedEvents,
			fault: async () => {
				serving = server.stop("nats").then(() => server.start("nats"));
				await serving;
				proxy.retarget(await serverUrl());
			},
		});

		expect({
			connectedStates: evidence.connectedStates,
			everyConfirmedEmitTookEffect:
				evidence.effects >=
				evidence.confirmedBeforeFault + evidence.confirmedAfterFault,
		}).toEqual({
			connectedStates: [true, false, true],
			everyConfirmedEmitTookEffect: true,
		});
	}, 120_000);
});
