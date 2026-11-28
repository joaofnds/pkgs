import { beforeEach, describe, expect, it } from "bun:test";
import {
	ConnectionLifecycle,
	ConnectionListener,
} from "./connection-lifecycle";
import { ConnectionStateProbe } from "./test-support/connection-state-probe";
import { FakeConnection } from "./test-support/fake-connection";
import { RecordingBrokerProbe } from "./test-support/recording-broker-probe";

const SERVER = "nats://localhost:4222";

class RecordingListener implements ConnectionListener {
	readonly events: string[] = [];

	disconnected(): void {
		this.events.push("disconnected");
	}

	reconnected(): void {
		this.events.push("reconnected");
	}
}

describe(ConnectionLifecycle, () => {
	let probe: RecordingBrokerProbe;

	beforeEach(() => {
		probe = new RecordingBrokerProbe();
	}, 30_000);

	it("reports disconnected on a disconnect status", async () => {
		await new ConnectionLifecycle(probe).watch(
			new FakeConnection([{ type: "disconnect", server: SERVER }]),
		);

		expect(probe.disconnectedCount).toBe(1);
		expect(probe.reconnectedCount).toBe(0);
	});

	it("reports reconnected on a reconnect status", async () => {
		await new ConnectionLifecycle(probe).watch(
			new FakeConnection([{ type: "reconnect", server: SERVER }]),
		);

		expect(probe.reconnectedCount).toBe(1);
		expect(probe.disconnectedCount).toBe(0);
	});

	it("updates the subscriber state before connection probes read it", async () => {
		let subscriberConnected = true;
		const observer = new ConnectionStateProbe(() => subscriberConnected);
		const lifecycle = new ConnectionLifecycle(observer);
		lifecycle.subscribe({
			disconnected() {
				subscriberConnected = false;
			},
			reconnected() {
				subscriberConnected = true;
			},
		});

		await lifecycle.watch(
			new FakeConnection([
				{ type: "disconnect", server: SERVER },
				{ type: "reconnect", server: SERVER },
			]),
		);

		expect(observer.readings).toEqual([false, true]);
	});

	it("ignores statuses that are not connection transitions", async () => {
		await new ConnectionLifecycle(probe).watch(
			new FakeConnection([{ type: "update" }, { type: "ldm", server: SERVER }]),
		);

		expect(probe.disconnectedCount).toBe(0);
		expect(probe.reconnectedCount).toBe(0);
	});

	it("tells a subscriber of each disconnect and reconnect, in order", async () => {
		const lifecycle = new ConnectionLifecycle(probe);
		const listener = new RecordingListener();
		lifecycle.subscribe(listener);

		await lifecycle.watch(
			new FakeConnection([
				{ type: "disconnect", server: SERVER },
				{ type: "reconnect", server: SERVER },
			]),
		);

		expect(listener.events).toEqual(["disconnected", "reconnected"]);
	});

	it("tells a listener nothing once it unsubscribes", async () => {
		const lifecycle = new ConnectionLifecycle(probe);
		const listener = new RecordingListener();
		const unsubscribe = lifecycle.subscribe(listener);

		unsubscribe();
		await lifecycle.watch(
			new FakeConnection([{ type: "disconnect", server: SERVER }]),
		);

		expect(listener.events).toEqual([]);
	});
});
