import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import { Broker, JsonCodec, RetryPolicy, SystemClock } from "@joaofnds/flume";
import { DeliveryLedger, LedgerPublishOutcome } from "./delivery-ledger";
import { FaultProxy } from "./fault-proxy";

interface HungConnectionBroker extends Broker {
	close(): Promise<void>;
}

interface HungConnectionControls {
	readonly topic: string;
	readonly proxy: FaultProxy;
	readonly retry: RetryPolicy;
	// How long every new connection stays silent after the cut.
	readonly hangMs: number;
	// How long after the hang ends an emit may take to be confirmed again.
	readonly recoveryMs: number;
	// How long after the last emit every confirmed emit may take to take effect.
	readonly deliveryMs: number;
	open(): Promise<HungConnectionBroker>;
}

const EMIT_INTERVAL_MS = 20;

/** Emits steadily through a broker whose connections are cut and whose
 * reconnects reach a peer that accepts and never answers, then lets them
 * through again. Every emit must settle, every confirmed emit must take
 * effect exactly once, and the broker must confirm emits again within the
 * recovery bound and deliver every confirmed emit within the delivery
 * bound. */
export async function hungConnectionScenario(
	controls: HungConnectionControls,
): Promise<void> {
	const ledger = new DeliveryLedger();
	const broker = await controls.open();
	const app = ledger.instance({
		namespace: "ledger",
		broker,
		codec: new JsonCodec(),
		clock: new SystemClock(),
	});
	let effects = 0;
	const destination = app.subscribe(controls.topic, "receipt", {
		retry: controls.retry,
		handler: {
			async handle(event) {
				const { ledgerKey } = event.payload as { ledgerKey: string };
				ledger.observe({
					kind: "effect",
					destination,
					key: ledgerKey,
					recordId: String(effects++),
				});
			},
		},
	});
	const emitted: { key: string; settled: Promise<void> }[] = [];
	let producing = true;
	let producer = Promise.resolve();
	const produce = async () => {
		while (producing) {
			const key = `e${emitted.length}`;
			const settled = app
				.emit(controls.topic, key, { allowRedelivery: true })
				.then(
					() => {},
					() => {},
				);
			emitted.push({ key, settled });
			await sleep(EMIT_INTERVAL_MS);
		}
	};
	const outcome = (key: string): LedgerPublishOutcome | undefined =>
		ledger.outcome(controls.topic, key);
	const confirmedAfter = async (
		since: number,
		within: number,
		label: string,
	): Promise<void> => {
		const deadline = performance.now() + within;
		while (
			!emitted.slice(since).some(({ key }) => outcome(key) === "confirmed")
		) {
			if (performance.now() >= deadline)
				throw new Error(`no emit was confirmed ${label} within ${within} ms`);
			await sleep(EMIT_INTERVAL_MS);
		}
	};

	try {
		await app.flume.start();
		producer = produce();
		await confirmedAfter(0, controls.recoveryMs, "before the cut");

		controls.proxy.holdNew();
		controls.proxy.sever();
		await sleep(controls.hangMs);
		assert.ok(
			controls.proxy.heldConnections > 0,
			"the broker should have dialed the silent peer during the hang",
		);
		controls.proxy.acceptNew();

		await confirmedAfter(emitted.length, controls.recoveryMs, "after the hang");
		producing = false;
		await producer;
		const pending = await Promise.race([
			Promise.all(emitted.map(({ settled }) => settled)).then(() => []),
			sleep(controls.recoveryMs).then(() =>
				emitted
					.filter(({ key }) => outcome(key) === "pending")
					.map(({ key }) => key),
			),
		]);
		assert.deepEqual(pending, [], "every emit should settle");
		await ledger.verify({ within: controls.deliveryMs, quietFor: 1000 });
		const repeated = emitted
			.filter(({ key }) => outcome(key) === "confirmed")
			.filter(({ key }) => ledger.counts(destination, key).effects !== 1)
			.map(({ key }) => key);
		assert.deepEqual(
			repeated,
			[],
			"every confirmed emit should take effect once",
		);
	} finally {
		producing = false;
		await producer;
		await app.flume.stop();
		await broker.close();
	}
}
