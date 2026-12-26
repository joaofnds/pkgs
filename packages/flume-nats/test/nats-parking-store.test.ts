import { afterEach, beforeEach, describe, expect, it } from "bun:test";

import {
	SystemClock,
	SystemRandom,
	TopologyWriteRefusedError,
} from "@joaofnds/flume";
import {
	disposeInTurn,
	FaultProxy,
	frameMover,
	rejectionOf,
} from "@joaofnds/flume-test-support";
import { SubscriptionAddress } from "@joaofnds/flume/adapter";
import { Declarer } from "@joaofnds/flume/adapter/testing";
import { FakeClock } from "@joaofnds/flume/testing";
import { jetstreamManager } from "@nats-io/jetstream";
import { connect, TimeoutError } from "@nats-io/transport-node";

import { parkingStreamName, parkingSubject } from "../src/nats-names";
import { NatsParkingStore } from "../src/nats-parking-store";
import { StreamPublisher } from "../src/stream-publisher";
import { brokerUrl } from "./broker-url";
import { declaration } from "./support/declaration";
import { JetStreamInspector } from "./support/jetstream-inspector";
import { labelPrintOf } from "./support/label-print-of";
import { OpenedBrokers } from "./support/opened-brokers";
import { uniqueTopic } from "./support/unique-topic";
import { untilWaitingPast } from "./support/until-waiting-past";

const systemClock = new SystemClock();
const random = new SystemRandom();
const ANSWERED_WITHIN_MS = 200;
const NEXT_TRY_WITHIN_MS = 1_000;

const unbounded = new AbortController().signal;

describe(NatsParkingStore, () => {
	const brokers = new OpenedBrokers({ clock: systemClock, random });
	let proxy: FaultProxy;
	let proxied: JetStreamInspector;
	let clock: FakeClock;
	let parking: NatsParkingStore;
	let subscription: SubscriptionAddress;
	let stream: string;

	beforeEach(async () => {
		const topic = uniqueTopic();
		const broker = await brokers.connect();

		subscription = labelPrintOf(topic);
		stream = parkingStreamName(topic);
		await new Declarer(broker.topology).declare(declaration(topic));

		proxy = await FaultProxy.start(brokerUrl());

		const connection = await connect({ servers: proxy.url });

		proxied = new JetStreamInspector(
			connection,
			await jetstreamManager(connection, { timeout: ANSWERED_WITHIN_MS }),
		);
		await proxied.client.publish(parkingSubject(subscription), "first");
		clock = new FakeClock();

		const instance = { clock, random: new SystemRandom() };

		parking = new NatsParkingStore(
			() => proxied,
			new StreamPublisher(() => proxied, instance),
			instance,
		);
	});

	afterEach(async () => {
		proxy.resume();
		await disposeInTurn(proxied, brokers);
		proxy.close();
	});

	it("asks again for an entry the server left unanswered", async () => {
		const asked = proxy.stallOn(`MSG.GET.${stream}`);
		const listing = parking.list(subscription, { limit: 1 }, unbounded);
		await asked;
		await untilWaitingPast(0, clock);

		proxy.resume();
		clock.advance(NEXT_TRY_WITHIN_MS);

		expect(await listing).toEqual([
			{
				kind: "frame",
				position: "1",
				frame: new TextEncoder().encode("first"),
			},
		]);
	});

	it("asks for an entry no more once its signal aborts", async () => {
		const caller = new AbortController();
		const reason = new Error("the operator cancelled the listing");
		const asked = proxy.stallOn(`MSG.GET.${stream}`);
		const refusal = rejectionOf(
			parking.list(subscription, { limit: 1 }, caller.signal),
		);
		await asked;
		await untilWaitingPast(0, clock);

		caller.abort(reason);

		expect({
			refusal: await refusal,
			waiting: clock.pendingTimers,
		}).toEqual({ refusal: reason, waiting: 0 });
	});

	describe("when the server never answers an entry's delete", () => {
		it("refuses the entry as unavailable", async () => {
			const deleting = proxy.stallOn(`MSG.DELETE.${stream}`);
			const refusal = rejectionOf(
				parking.redrive(subscription, { limit: 1 }, frameMover, unbounded),
			);

			await deleting;

			expect(await refusal).toEqual(
				expect.objectContaining({
					constructor: TopologyWriteRefusedError,
					reason: "unavailable",
					cause: expect.any(TimeoutError),
				}),
			);
		});
	});
});
