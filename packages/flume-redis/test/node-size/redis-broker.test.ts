import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import { SystemClock, SystemRandom } from "@joaofnds/flume";
import { createFlumeInstance } from "@joaofnds/flume/testing";
import { createClient } from "redis";
import { RedisBroker } from "../../src/redis-broker";
import { RecordingBrokerProbe } from "../../src/test-support/recording-broker-probe";
import { UnsupportedNodeSizeError } from "../../src/unsupported-node-size-error";
import { brokerUrl } from "../broker-url";

const random = new SystemRandom();

describe(RedisBroker, () => {
	let inspector: ReturnType<typeof createClient>;
	let brokers: RedisBroker[] = [];

	beforeAll(async () => {
		inspector = createClient({ url: brokerUrl() });
		await inspector.connect();
	});

	afterAll(() => inspector.destroy());

	afterEach(async () => {
		await Promise.all(
			brokers.map((broker) => broker.close(new AbortController().signal)),
		);
		brokers = [];
	});

	function brokerAt(url: string, probe: RecordingBrokerProbe): RedisBroker {
		const broker = new RedisBroker(
			createFlumeInstance({
				clock: new SystemClock(),
				random,
			}),
			{
				url,
				probe,
			},
		);
		brokers.push(broker);
		return broker;
	}

	async function maxEntries(entries: string): Promise<AsyncDisposable> {
		const previous = await inspector.configGet("stream-node-max-entries");
		await inspector.configSet("stream-node-max-entries", entries);
		return {
			[Symbol.asyncDispose]: async () => {
				await inspector.configSet(previous);
			},
		};
	}

	async function userWithoutConfig(): Promise<
		AsyncDisposable & { readonly url: string }
	> {
		const name = `flume-${random.id()}`;
		await inspector.aclSetUser(name, [
			"on",
			`>${name}`,
			"~*",
			"&*",
			"+@all",
			"-config",
		]);
		const url = new URL(brokerUrl());
		url.username = name;
		url.password = name;
		return {
			url: url.toString(),
			[Symbol.asyncDispose]: async () => {
				await inspector.aclDelUser(name);
			},
		};
	}

	it("starts silently on a server whose stream nodes are bounded", async () => {
		const probe = new RecordingBrokerProbe();
		const broker = brokerAt(brokerUrl(), probe);

		await broker.connect(new AbortController().signal);

		expect({
			connected: broker.connected,
			unknown: probe.nodeSizeUnknownCauses,
		}).toEqual({ connected: true, unknown: [] });
	});

	it("refuses to start on a server whose stream nodes have no bound on entries", async () => {
		await using _ = await maxEntries("0");
		const broker = brokerAt(brokerUrl(), new RecordingBrokerProbe());

		const refusal = await broker
			.connect(new AbortController().signal)
			.catch((reason: unknown) => reason);

		expect(refusal).toEqual(
			expect.objectContaining({
				constructor: UnsupportedNodeSizeError,
				setting: "stream-node-max-entries",
				value: "0",
			}),
		);
	});

	describe("when its credentials cannot read the server's configuration", () => {
		it("starts and warns once that the stream node size is unknown", async () => {
			await using _ = await maxEntries("0");
			await using user = await userWithoutConfig();
			const probe = new RecordingBrokerProbe();
			const broker = brokerAt(user.url, probe);

			await broker.connect(new AbortController().signal);

			expect({
				connected: broker.connected,
				unknown: probe.nodeSizeUnknownCauses,
			}).toEqual({
				connected: true,
				unknown: [
					{
						name: "Error",
						message: expect.stringMatching(/^NOPERM /),
						stack: expect.any(String),
					},
				],
			});
		});
	});
});
