import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
} from "bun:test";
import { join } from "node:path";
import {
	Flume,
	PublishUnknownError,
	Retention,
	SystemClock,
	SystemRandom,
	Topic,
} from "@joaofnds/flume";
import { createFlumeInstance, FakeProbe } from "@joaofnds/flume/testing";
import { pollUntil, RedisReplication } from "@joaofnds/flume-test-support";
import { createClient } from "redis";
import { AppendOnlyFileRequiredError } from "../src/append-only-file-required-error";
import { redisBroker } from "../src/index";
import { RedisBroker } from "../src/redis-broker";
import { RedisConfirmation } from "../src/redis-broker-options";
import { topicStreamKey } from "../src/redis-keys";
import { RecordingBrokerProbe } from "../src/test-support/recording-broker-probe";
import { rejectionOf } from "../src/test-support/rejection-of";
import { CONFIRMATION_TIMEOUT_MS } from "../src/write-confirmation";
import { brokerUrl } from "./broker-url";
import { monitored } from "./monitored-commands";

const REPLICATION_FILE = join(__dirname, "..", "replication.yaml");
const HOUR_MS = 60 * 60 * 1000;
/** Outlasts the confirmation's own 5 s wait, so the broker's answer arrives before the dispatcher's deadline. */
const PUBLISH_DEADLINE_MS = 10_000;
/** What a `WAIT` that gives up at its timeout takes past it: one round trip and the emit's own work. */
const CONFIRMATION_SLACK_MS = 1_000;

const systemClock = new SystemClock();
const random = new SystemRandom();

describe("RedisBroker confirmation", () => {
	let replication: RedisReplication;
	let primary: ReturnType<typeof createClient>;
	let flumes: Flume[];
	let brokers: RedisBroker[];

	beforeAll(async () => {
		replication = await RedisReplication.start(REPLICATION_FILE, random);
		primary = createClient({ url: await replication.url("primary") });
		await primary.connect();
		await pollUntil(
			"the replica finishes its first sync and follows the primary",
			async () =>
				/^slave0:.*state=online/m.test(await primary.info("replication")),
			30_000,
			systemClock,
		);
	}, 120_000);

	afterAll(async () => {
		primary.destroy();
		await replication[Symbol.asyncDispose]();
	});

	beforeEach(() => {
		flumes = [];
		brokers = [];
	});

	afterEach(async () => {
		await replication.resumeReplica().catch(() => {});
		await Promise.all([
			...flumes.map((flume) => flume.stop()),
			...brokers.map((broker) => broker.close(new AbortController().signal)),
		]);
	});

	async function started(
		confirm: RedisConfirmation,
		{ deduplication = false, topic = `orders.${random.id()}` } = {},
	): Promise<{
		flume: Flume;
		topic: string;
	}> {
		const flume = new Flume({
			namespace: "billing",
			broker: redisBroker({
				url: await replication.url("primary"),
				confirm,
				deduplication,
			}),
			probe: new FakeProbe(),
			publishDeadlineMs: PUBLISH_DEADLINE_MS,
		});
		flumes.push(flume);
		flume.topic(topic, {
			retention: Retention.window({ maxAgeMs: HOUR_MS }),
		});
		await flume.start();
		return { flume, topic };
	}

	function brokerAt(
		url: string,
		confirm: RedisConfirmation,
		probe: RecordingBrokerProbe,
	): RedisBroker {
		const broker = new RedisBroker(
			createFlumeInstance({ clock: new SystemClock(), random }),
			{ url, confirm, probe },
		);
		brokers.push(broker);
		return broker;
	}

	async function waitingForReplicas(): Promise<void> {
		await pollUntil(
			"an emit waits for its replicas",
			async () =>
				(await primary.clientList()).some(
					(client) =>
						/^flume:.*:publish(:\d+)?$/.test(client.name) &&
						client.flags.includes("b") &&
						client.cmd === "wait",
				),
			5_000,
			systemClock,
		);
	}

	async function serverConfig(
		url: string,
		settings: Record<string, string>,
	): Promise<AsyncDisposable> {
		const server = createClient({ url });
		await server.connect();
		const previous = await server.configGet(Object.keys(settings));
		await server.configSet(settings);
		return {
			[Symbol.asyncDispose]: async () => {
				await server.configSet(previous);
				server.destroy();
			},
		};
	}

	async function aclUser(
		rules: string[],
	): Promise<AsyncDisposable & { readonly url: string }> {
		const name = `flume-${random.id()}`;
		const server = createClient({ url: brokerUrl() });
		await server.connect();
		await server.aclSetUser(name, ["on", `>${name}`, ...rules]);
		const url = new URL(brokerUrl());
		url.username = name;
		url.password = name;
		return {
			url: url.toString(),
			[Symbol.asyncDispose]: async () => {
				await server.aclDelUser(name);
				server.destroy();
			},
		};
	}

	function settled(emit: Promise<void>): () => boolean {
		let done = false;
		emit.then(
			() => {
				done = true;
			},
			() => {
				done = true;
			},
		);
		return () => done;
	}

	it("resolves an emit under confirmation by one replica only once the paused replica resumes", async () => {
		const { flume, topic } = await started({ replicas: 1 });
		await replication.pauseReplica();

		const emit = flume.emit(topic, { order: 1 });
		const isSettled = settled(emit);
		await waitingForReplicas();
		const settledWhilePaused = isSettled();
		await replication.resumeReplica();

		expect(settledWhilePaused).toBe(false);
		expect(await emit).toBeUndefined();
	});

	it("confirms by the number of replicas it started with after the caller changes its options", async () => {
		const confirm = { replicas: 1 };
		const { flume, topic } = await started(confirm);

		confirm.replicas = 2;

		expect(await flume.emit(topic, { order: 1 })).toBeUndefined();
	});

	it("holds a deduplicated retry from another instance under confirmation by one replica until the paused replica resumes", async () => {
		const { flume, topic } = await started(
			{ replicas: 1 },
			{ deduplication: true },
		);
		const { flume: other } = await started(
			{ replicas: 1 },
			{ deduplication: true, topic },
		);
		await replication.pauseReplica();
		const first = await rejectionOf(
			flume.emit(topic, { order: 1 }, { id: "order-1" }),
		);

		const retry = other.emit(topic, { order: 1 }, { id: "order-1" });
		const isSettled = settled(retry);
		await waitingForReplicas();
		const settledWhilePaused = isSettled();
		await replication.resumeReplica();

		expect(first).toEqual(
			expect.objectContaining({
				constructor: PublishUnknownError,
				reason: "deadline",
			}),
		);
		expect(settledWhilePaused).toBe(false);
		expect(await retry).toBeUndefined();
		expect(await primary.xLen(topicStreamKey(new Topic(topic)))).toBe(1);
	});

	it("waits for the append-only file on the connection that wrote an emit under confirmation by the disk", async () => {
		const { flume, topic } = await started("disk");

		const commands = await monitored(primary, () =>
			flume.emit(topic, { order: 1 }),
		);

		const written = commands.findIndex(({ args }) => args[0] === "XADD");
		const confirmed = commands.findIndex(
			(entry) => entry.args.slice(0, 3).join(" ") === "WAITAOF 1 0",
		);
		expect(written).toBeGreaterThanOrEqual(0);
		expect(confirmed).toBeGreaterThan(written);
		expect(commands[confirmed]?.connection).toBe(commands[written]?.connection);
	});

	it("rejects an emit as unknown when fewer replicas than it asks for confirm it within 5 s", async () => {
		const { flume, topic } = await started({ replicas: 2 });

		const startedAt = systemClock.monotonicNow();
		const rejection = await rejectionOf(flume.emit(topic, { order: 1 }));
		const elapsedMs = systemClock.monotonicNow() - startedAt;

		expect(elapsedMs).toBeGreaterThanOrEqual(CONFIRMATION_TIMEOUT_MS);
		expect(elapsedMs).toBeLessThan(
			CONFIRMATION_TIMEOUT_MS + CONFIRMATION_SLACK_MS,
		);
		expect(rejection).toEqual(
			expect.objectContaining({
				constructor: PublishUnknownError,
				reason: "deadline",
			}),
		);
	});

	describe("when it starts", () => {
		it("refuses to start under confirmation by the disk on a server without an append-only file", async () => {
			await using _ = await serverConfig(brokerUrl(), { appendonly: "no" });
			const broker = brokerAt(brokerUrl(), "disk", new RecordingBrokerProbe());

			const refusal = await rejectionOf(
				broker.connect(new AbortController().signal),
			);

			expect(refusal).toBeInstanceOf(AppendOnlyFileRequiredError);
		});

		it.each<[RedisConfirmation, string]>([
			[{ replicas: 1 }, "wait"],
			["disk", "waitaof"],
		])(
			"refuses to start under confirmation %p when the server denies its credentials %s",
			async (confirm, command) => {
				await using _ = await serverConfig(brokerUrl(), { appendonly: "yes" });
				await using user = await aclUser(["~*", "&*", "+@all", `-${command}`]);
				const broker = brokerAt(user.url, confirm, new RecordingBrokerProbe());

				const refusal = await rejectionOf(
					broker.connect(new AbortController().signal),
				);

				expect(refusal).toEqual(
					expect.objectContaining({
						message: expect.stringMatching(/^NOPERM /),
					}),
				);
			},
		);

		it("warns that confirmation is unreachable when fewer replicas are connected than it asks for", async () => {
			const probe = new RecordingBrokerProbe();
			const broker = brokerAt(
				await replication.url("primary"),
				{ replicas: 2 },
				probe,
			);

			await broker.connect(new AbortController().signal);

			expect({
				connected: broker.connected,
				unreachable: probe.confirmUnreachableCalls,
			}).toEqual({
				connected: true,
				unreachable: [{ replicas: 2, connected: 1 }],
			});
		});

		it("starts silently when as many replicas are connected as it asks for", async () => {
			const probe = new RecordingBrokerProbe();
			const broker = brokerAt(
				await replication.url("primary"),
				{ replicas: 1 },
				probe,
			);

			await broker.connect(new AbortController().signal);

			expect(probe.confirmUnreachableCalls).toEqual([]);
		});
	});
});
