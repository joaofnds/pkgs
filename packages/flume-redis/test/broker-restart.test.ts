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
import { createClient, RESP_TYPES } from "redis";
import { redisBroker } from "../src/index";
import { ENVELOPE_FIELD, topicStreamKey } from "../src/redis-keys";

const RESTART_FILE = join(__dirname, "..", "restart.yaml");
const random = new SystemRandom();
const LEASE_MS = 5_000;

describe("RedisBroker across a restart of its server with its data", () => {
	let server: ComposeProject;
	/** Settles once the server serves again after a restart, since a stopped server cannot be read. */
	let serving: Promise<void> = Promise.resolve();

	beforeAll(async () => {
		server = await ComposeProject.up({
			file: RESTART_FILE,
			name: `pkgs-test-redis-restart-${random.id()}`,
		});
	}, 120_000);

	afterAll(async () => {
		await server[Symbol.asyncDispose]();
	});

	/** Docker publishes the restarted server on a new port, so each call reads it again. */
	async function serverUrl(): Promise<string> {
		return `redis://${await server.address("redis", 6379)}`;
	}

	async function connectedInspector() {
		const inspector = createClient({ url: await serverUrl() });
		await inspector.connect();
		return inspector;
	}

	/** Reads the topic's stream apart from flume, on the server as it is now. */
	const storedEvents: StoredEvents = {
		has: async ({ topic, eventId }) => {
			await serving;
			const inspector = await connectedInspector();
			try {
				const entries = await inspector
					.withTypeMapping({ [RESP_TYPES.BLOB_STRING]: Buffer })
					.xRange(topicStreamKey(new Topic(topic)), "-", "+");
				return (entries ?? []).some(
					({ message }) =>
						Envelope.parse(message[ENVELOPE_FIELD]).id.value === eventId,
				);
			} finally {
				inspector.destroy();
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
			broker: redisBroker({ url: proxy.url }),
			storedEvents,
			fault: async () => {
				serving = server.stop("redis").then(() => server.start("redis"));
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
