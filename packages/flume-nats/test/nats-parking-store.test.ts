import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
	SystemClock,
	SystemRandom,
	TopologyWriteRefusedError,
} from "@joaofnds/flume";
import {
	createFlumeInstance,
	Declarer,
	FakeClock,
} from "@joaofnds/flume/testing";
import { FaultProxy, pollUntil } from "@joaofnds/flume-test-support";
import { jetstream, jetstreamManager } from "@nats-io/jetstream";
import { connect, NatsConnection, TimeoutError } from "@nats-io/transport-node";
import { natsBroker } from "../src/index";
import { parkingStreamName, parkingSubject } from "../src/nats-names";
import { NatsParkingStore } from "../src/nats-parking-store";
import { brokerUrl } from "./broker-url";
import { rejectionOf } from "./rejection-of";
import { declaration } from "./support/declaration";
import { frameMover } from "./support/frame-mover";
import { labelPrintOf } from "./support/label-print-of";
import { sessionThrough } from "./support/session-through";
import { uniqueTestTopic } from "./support/unique-test-topic";

/** How long the store's client waits for each answer, short so a test may let one pass. */
const ANSWERED_WITHIN_MS = 200;
/** Longer than any wait between two tries. */
const NEXT_TRY_WITHIN_MS = 1_000;

const random = new SystemRandom();
const systemClock = new SystemClock();

describe(NatsParkingStore, () => {
	let opened: AsyncDisposableStack;
	let proxy: FaultProxy;
	let connection: NatsConnection;
	let clock: FakeClock;
	let parking: NatsParkingStore;

	beforeEach(async () => {
		opened = new AsyncDisposableStack();
		proxy = opened.use(await FaultProxy.start(brokerUrl()));
		connection = await connect({ servers: proxy.url });
		opened.defer(async () => {
			proxy.resume();
			await connection.close();
		});
		clock = new FakeClock();
		const manager = await jetstreamManager(connection, {
			timeout: ANSWERED_WITHIN_MS,
		});
		parking = new NatsParkingStore(() => sessionThrough(connection, manager), {
			clock,
			random,
		});
	});

	afterEach(() => opened.disposeAsync());

	/** A label printer declared on a topic of its own, with one entry parked for it. */
	async function oneParked() {
		const { topic } = uniqueTestTopic();
		const broker = natsBroker({ servers: [brokerUrl()], replicas: 1 })(
			createFlumeInstance({ clock: systemClock, random }),
		);
		const { signal } = new AbortController();
		opened.defer(() => broker.close(signal));
		await broker.connect(signal);
		await new Declarer(broker.topology).declare(declaration(topic));
		const subscription = labelPrintOf(topic);
		await jetstream(connection).publish(parkingSubject(subscription), "first");
		return { subscription, stream: parkingStreamName(topic) };
	}

	function waitingToAskAgain(): Promise<void> {
		return pollUntil(
			"the store waits to ask again",
			() => clock.pendingTimers > 0,
			5_000,
			systemClock,
		);
	}

	it("asks again for an entry the server left unanswered", async () => {
		const { subscription, stream } = await oneParked();
		const asked = proxy.stallOn(`MSG.GET.${stream}`);
		const listing = parking.list(
			subscription,
			{ limit: 1 },
			new AbortController().signal,
		);
		await asked;
		await waitingToAskAgain();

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
		const { subscription, stream } = await oneParked();
		const caller = new AbortController();
		const reason = new Error("the operator cancelled the listing");
		const asked = proxy.stallOn(`MSG.GET.${stream}`);
		const refusal = rejectionOf(
			parking.list(subscription, { limit: 1 }, caller.signal),
		);
		await asked;
		await waitingToAskAgain();

		caller.abort(reason);

		expect({
			refusal: await refusal,
			waiting: clock.pendingTimers,
		}).toEqual({ refusal: reason, waiting: 0 });
	});

	it("refuses as unavailable an entry whose delete the server never answers", async () => {
		const { subscription, stream } = await oneParked();
		const deleting = proxy.stallOn(`MSG.DELETE.${stream}`);
		const refusal = rejectionOf(
			parking.redrive(
				subscription,
				{ limit: 1 },
				frameMover,
				new AbortController().signal,
			),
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
