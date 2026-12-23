import { afterEach, describe, expect, it } from "bun:test";
import { SystemClock } from "@joaofnds/flume";
import { FaultProxy, pollUntil } from "@joaofnds/flume-test-support";
import { RedisBroker } from "../../src/redis-broker";
import { RecordingBrokerProbe } from "../../src/test-support/recording-broker-probe";
import { rejectionOf } from "../../src/test-support/rejection-of";
import { brokerUrl } from "../broker-url";
import { OpenedBrokers } from "../support/opened-brokers";

const systemClock = new SystemClock();

describe(RedisBroker, () => {
	const brokers = new OpenedBrokers();

	afterEach(() => brokers.close());

	describe("broker probe", () => {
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

			proxy.acceptNew();

			await pollUntil(
				"the broker reads connected",
				() => broker.connected,
				15_000,
				systemClock,
			);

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
			const closedByPeer = expect.stringMatching(
				/^(Socket closed unexpectedly|read ECONNRESET)$/,
			);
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

		it("reports no disconnect when it closes", async () => {
			const probe = new RecordingBrokerProbe();
			const broker = await brokers.connect({ probe });

			await broker.close(new AbortController().signal);

			expect(probe.connectionEvents).toEqual(["connected"]);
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
	});
});
