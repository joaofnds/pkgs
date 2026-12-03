import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import {
	Broker,
	JsonCodec,
	SubscribeOptions,
	SystemClock,
} from "@joaofnds/flume";
import { DeliveryLedger, LedgerPublishOutcome } from "./delivery-ledger";
import { FaultProxy } from "./fault-proxy";
import { withinDeadline } from "./within-deadline";

interface HungConnectionBroker extends Broker {
	close(): Promise<void>;
}

interface HungConnectionControls {
	readonly topic: string;
	readonly proxy: FaultProxy;
	// Must match the provisioned subscription.
	readonly subscription: SubscribeOptions;
	readonly hangMs: number;
	readonly confirmAgainWithinMs: number;
	// Covers the broker's own redelivery of a delivery cut in flight.
	readonly deliverWithinMs: number;
	open(): Promise<HungConnectionBroker>;
}

const EMIT_INTERVAL_MS = 20;
const CLEANUP_MS = 5000;

/** Emits steadily through a broker whose connections are cut and whose
 * reconnects reach a peer that accepts and never answers, then lets them
 * through again. Every emit must settle, the broker must confirm emits again
 * within confirmAgainWithinMs, and every confirmed emit must reach the
 * handler within deliverWithinMs. At-least-once allows a redelivery, so the
 * handler commits one effect per event, as an idempotent handler does. */
export async function hungConnectionScenario(
	controls: HungConnectionControls,
): Promise<void> {
	const ledger = new DeliveryLedger();
	const emitted: { key: string; settled: Promise<void> }[] = [];
	let producing = true;
	let producer = Promise.resolve();
	let broker: HungConnectionBroker | undefined;
	let stopFlume = async () => {};

	try {
		broker = await controls.open();
		const app = ledger.instance({
			namespace: "ledger",
			broker,
			codec: new JsonCodec(),
			clock: new SystemClock(),
		});
		stopFlume = () => app.flume.stop();
		const destination = app.subscribe(controls.topic, "receipt", {
			...controls.subscription,
			handler: {
				async handle(event) {
					const { ledgerKey } = event.payload as { ledgerKey: string };
					ledger.observe({
						kind: "effect",
						destination,
						key: ledgerKey,
						recordId: ledgerKey,
					});
				},
			},
		});
		const outcome = (key: string): LedgerPublishOutcome | undefined =>
			ledger.outcome(controls.topic, key);
		const confirmedAfter = async (since: number, label: string) => {
			const deadline = performance.now() + controls.confirmAgainWithinMs;
			while (
				!emitted.slice(since).some(({ key }) => outcome(key) === "confirmed")
			) {
				if (performance.now() >= deadline)
					throw new Error(
						`no emit was confirmed ${label} within ${controls.confirmAgainWithinMs} ms`,
					);
				await sleep(EMIT_INTERVAL_MS);
			}
		};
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

		await app.flume.start();
		producer = produce();
		await confirmedAfter(0, "before the cut");

		const heldBefore = controls.proxy.connectionsHeld;
		controls.proxy.holdNew();
		controls.proxy.sever();
		await sleep(controls.hangMs);
		assert.ok(
			controls.proxy.connectionsHeld > heldBefore,
			"the broker should have dialed the silent peer during the hang",
		);
		controls.proxy.acceptNew();

		await confirmedAfter(emitted.length, "after the hang");
		producing = false;
		await producer;
		await withinDeadline(
			() => Promise.all(emitted.map(({ settled }) => settled)),
			controls.confirmAgainWithinMs,
			"settling every emit",
		);
		await ledger.verify({ within: controls.deliverWithinMs, quietFor: 1000 });
	} finally {
		producing = false;
		await producer;
		const opened = broker;
		try {
			await withinDeadline(stopFlume, CLEANUP_MS, "Flume stop");
		} finally {
			if (opened)
				await withinDeadline(() => opened.close(), CLEANUP_MS, "broker close");
		}
	}
}
