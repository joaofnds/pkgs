import { Codec, Flume, JsonCodec } from "@joaofnds/flume";
import { Broker } from "@joaofnds/flume/adapter";
import {
	FakeBroker,
	FakeClock,
	FakeRandom,
	FakeServer,
} from "@joaofnds/flume/testing";

import { DeliveryLedger } from "../src/delivery-ledger";
import { LedgerInstance } from "../src/ledger-instance";
import { runOnClock } from "../src/run-on-clock";
import { StoredEvents } from "../src/stored-events";
import { ServerStoredEvents } from "./server-stored-events";

export const ORDERS = "orders";
export const REFUNDS = "refunds";
export const ORDER = "order-1";

export interface FakeLedgerInstance extends LedgerInstance {
	readonly broker: FakeBroker;
}

export class LedgerHarness {
	readonly clock: FakeClock;
	readonly server: FakeServer;
	readonly ledger: DeliveryLedger;
	private readonly running: Flume[] = [];

	constructor({
		clock = new FakeClock(),
		server = new FakeServer(),
		storedEvents = new ServerStoredEvents(server),
	}: {
		readonly clock?: FakeClock;
		readonly server?: FakeServer;
		readonly storedEvents?: StoredEvents;
	} = {}) {
		this.clock = clock;
		this.server = server;
		this.ledger = new DeliveryLedger({
			clock,
			random: new FakeRandom(),
			storedEvents,
		});
	}

	instance({
		wrap = (inner) => inner,
		codec = new JsonCodec(),
		on = this.server,
	}: {
		readonly wrap?: (inner: FakeBroker) => Broker;
		readonly codec?: Codec;
		readonly on?: FakeServer;
	} = {}): FakeLedgerInstance {
		const app = this.ledger.instance({
			namespace: "ns",
			broker: (flume) => wrap(on.connect(flume)),
			codec,
		});

		app.flume.topic(ORDERS);
		app.flume.topic(REFUNDS);

		return { ...app, broker: on.broker(app.flume.instanceId) };
	}

	async start(app: LedgerInstance): Promise<void> {
		this.running.push(app.flume);
		await app.flume.start();
	}

	async stop(): Promise<void> {
		await runOnClock(
			this.clock,
			Promise.all(this.running.map((flume) => flume.stop())),
		);
	}
}
