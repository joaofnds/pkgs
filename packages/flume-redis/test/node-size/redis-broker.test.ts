import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import { SystemClock, SystemRandom } from "@joaofnds/flume";
import { observedFailure } from "@joaofnds/flume-test-support";
import { RedisBroker } from "../../src/redis-broker";
import { RecordingBrokerProbe } from "../../src/test-support/recording-broker-probe";
import { UnsupportedNodeSizeError } from "../../src/unsupported-node-size-error";
import { InspectedServer } from "../support/inspected-server";
import { OpenedBrokers } from "../support/opened-brokers";
import { serverConfig } from "../support/server-config";

const systemClock = new SystemClock();
const random = new SystemRandom();

describe(RedisBroker, () => {
	let server: InspectedServer;
	const brokers = new OpenedBrokers({ clock: systemClock, random });

	beforeAll(async () => {
		server = await InspectedServer.connect();
	});

	afterEach(() => brokers.close());

	afterAll(() => server.disconnect());

	it("starts silently on a server whose stream nodes are bounded", async () => {
		const probe = new RecordingBrokerProbe();
		const broker = brokers.build({ probe });

		await broker.connect(new AbortController().signal);

		expect({
			connected: broker.connected,
			unknown: probe.nodeSizeUnknownCauses,
		}).toEqual({ connected: true, unknown: [] });
	});

	it("refuses to start on a server whose stream nodes have no bound on entries", async () => {
		await using _ = await serverConfig(server.client, {
			"stream-node-max-entries": "0",
		});
		const broker = brokers.build({ probe: new RecordingBrokerProbe() });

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
			await using _ = await serverConfig(server.client, {
				"stream-node-max-entries": "0",
			});
			await using user = await server.userWithout("config");
			const probe = new RecordingBrokerProbe();
			const broker = brokers.build({ url: user.url, probe });

			await broker.connect(new AbortController().signal);

			expect({
				connected: broker.connected,
				unknown: probe.nodeSizeUnknownCauses,
			}).toEqual({
				connected: true,
				unknown: [
					observedFailure({
						name: "Error",
						message: expect.stringMatching(/^NOPERM /),
					}),
				],
			});
		});
	});
});
