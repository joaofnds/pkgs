import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import { SystemClock, SystemRandom } from "@joaofnds/flume";
import {
	FaultProxy,
	pollUntil,
	reconnected,
	rejectionOf,
} from "@joaofnds/flume-test-support";
import { RedisBroker } from "../../src/redis-broker";
import { RecordingBrokerProbe } from "../../src/test-support/recording-broker-probe";
import { brokerUrl } from "../broker-url";
import { InspectedServer } from "../support/inspected-server";
import { OpenedBrokers } from "../support/opened-brokers";
import { waitingRead } from "../support/waiting-read";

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

	describe("broker probe", () => {
		const closedByPeer = expect.stringMatching(
			/^(Socket closed unexpectedly|read ECONNRESET)$/,
		);

		it("reports connected, then one disconnect and one reconnect across an outage", async () => {
			using proxy = await FaultProxy.start(brokerUrl());
			const probe = new RecordingBrokerProbe();
			const broker = await brokers.connect({ url: proxy.url, probe });
			proxy.refuseNew();
			proxy.sever();
			await pollUntil(
				"the probe hears of the disconnect",
				() => !broker.connected && probe.connectionEvents.length === 2,
				5_000,
				systemClock,
			);

			await reconnected(proxy, () => broker.connected, systemClock);

			expect(probe.connectionEvents).toEqual([
				"connected",
				"disconnected",
				"reconnected",
			]);
		});

		it("reports why it lost its connection and why its dials fail", async () => {
			using proxy = await FaultProxy.start(brokerUrl());
			const probe = new RecordingBrokerProbe();
			await brokers.connect({ url: proxy.url, probe });
			proxy.refuseNew();

			proxy.sever();

			await pollUntil(
				"a failed dial is reported",
				() => probe.dialFailedCauses.length > 0,
				5_000,
				systemClock,
			);

			expect([probe.disconnectedCauses, probe.dialFailedCauses[0]]).toEqual([
				[expect.objectContaining({ message: closedByPeer })],
				expect.objectContaining({ message: closedByPeer }),
			]);
		});

		it("reports why it cannot dial a subscription's reading connection again", async () => {
			using proxy = await FaultProxy.start(brokerUrl());
			const { instance, probe } = await waitingRead(server, brokers, proxy.url);
			proxy.refuseNew();

			await server.connections.kill(
				await server.connections.readingIdOf(instance),
			);

			await pollUntil(
				"a failed dial is reported",
				() => probe.dialFailedCauses.length > 0,
				5_000,
				systemClock,
			);

			expect(probe.dialFailedCauses[0]).toEqual(
				expect.objectContaining({ message: closedByPeer }),
			);
		});

		it("reports nothing of a connect whose signal aborted, once the server answers it", async () => {
			using proxy = await FaultProxy.start(brokerUrl());
			const probe = new RecordingBrokerProbe();
			const broker = brokers.build({ url: proxy.url, probe });
			const starting = new AbortController();
			const lastAnswerHeld = proxy.stallOn("persistence");
			const connected = rejectionOf(broker.connect(starting.signal));
			await lastAnswerHeld;
			starting.abort(new Error("start deadline"));
			await connected;

			proxy.resume();
			await broker.topology.serverTime();

			expect(probe.connectionEvents).toEqual([]);
		});

		it("reports a connect after a close as connected, with no outage", async () => {
			const probe = new RecordingBrokerProbe();
			const broker = await brokers.connect({ probe });
			await broker.close(new AbortController().signal);

			await broker.connect(new AbortController().signal);

			expect(probe.connectionEvents).toEqual(["connected", "connected"]);
		});

		describe("when it closes", () => {
			it("reports no disconnect", async () => {
				const probe = new RecordingBrokerProbe();
				const broker = await brokers.connect({ probe });

				await broker.close(new AbortController().signal);

				expect(probe.connectionEvents).toEqual(["connected"]);
			});
		});
	});
});
