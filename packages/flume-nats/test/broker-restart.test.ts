import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { join } from "node:path";
import { SystemClock, SystemRandom } from "@joaofnds/flume";
import {
	ComposeProject,
	FaultProxy,
	faultUnderLoadScenario,
} from "@joaofnds/flume-test-support";
import { jetstreamManager } from "@nats-io/jetstream";
import { connect } from "@nats-io/transport-node";
import { natsBroker } from "../src/index";
import {
	JetStreamRead,
	positionsIn,
	storedEventsIn,
} from "./support/jetstream-reads";

const RESTART_FILE = join(__dirname, "restart.yaml");
const systemClock = new SystemClock();
const random = new SystemRandom();
const LEASE_MS = 5_000;

describe("NatsBroker across a restart of its server with its data", () => {
	let server: ComposeProject;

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

	/** Reads the server as it is now, on a connection of its own. */
	const readNow: JetStreamRead = async (read) => {
		const inspector = await connect({ servers: await serverUrl() });
		try {
			return await read(await jetstreamManager(inspector));
		} finally {
			await inspector.close();
		}
	};
	const storedEvents = storedEventsIn(readNow);
	const positions = positionsIn(readNow);

	it("resumes consuming and takes every confirmed emit to its effect once, keeping the live instance's broadcast position", async () => {
		using proxy = await FaultProxy.start(await serverUrl());

		const evidence = await faultUnderLoadScenario({
			clock: systemClock,
			random,
			topic: `orders.${random.id()}`,
			leaseMs: LEASE_MS,
			deliverWithinMs: LEASE_MS + 15_000,
			confirmAgainWithinMs: 30_000,
			broker: natsBroker({ servers: [proxy.url], replicas: 1 }),
			storedEvents,
			positions,
			fault: async () => {
				await server.stop("nats");
				await server.start("nats");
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
