import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { setImmediate } from "node:timers/promises";
import {
	type Broker,
	type ConsumerObservation,
	DeliveryAdmission,
	Flume,
	JsonCodec,
	SystemClock,
	Topic,
	TopologyManifest,
} from "@joaofnds/flume";
import { FakeProbe } from "@joaofnds/flume/testing";
import {
	natsAdmin,
	natsRuntime,
	redisAdminUrl,
	redisUrl,
} from "../benchmark/bench-endpoints";
import {
	declarationFor,
	openBroker,
	type ProvisionedFixture,
	provisionNats,
	provisionRedis,
} from "../benchmark/bench-topology";
import { reportFailure } from "./failure-report";
import { eventually } from "./local-broker-lab";

const namespace = "churn";
const worker = { namespace, name: "worker" };
const declaration = declarationFor(
	["held", "sibling"].map((name) => ({
		name,
		subscriptions: [
			{ ...worker, startFrom: "beginning", execution: { slots: 1 } },
		],
	})),
);
const manifest = new TopologyManifest(declaration);
const held = manifest.member(new Topic("held"), worker);
const sibling = manifest.member(new Topic("sibling"), worker);
const cycles = 6;

// Count subscriptions held by the application at the public broker boundary.
function observeLifetimes(native: Broker, listeners: Set<symbol>): Broker {
	const track = (lifetime: ConsumerObservation): ConsumerObservation => ({
		get state() {
			return lifetime.state;
		},
		terminal: lifetime.terminal,
		observeTerminal(listener) {
			const key = Symbol();
			listeners.add(key);
			const detach = lifetime.observeTerminal(listener);
			return () => {
				detach();
				listeners.delete(key);
			};
		},
	});
	return {
		lifetime: track(native.lifetime),
		publishWindow: native.publishWindow,
		publish: (...args) => native.publish(...args),
		consume: (...args) => native.consume(...args),
		async prepare(...args) {
			const handle = await native.prepare(...args);
			return {
				lifetime: track(handle.lifetime),
				activate: () => handle.activate(),
				stop: () => handle.stop(),
			};
		},
	};
}

async function qualify(fixture: ProvisionedFixture) {
	const gate = Promise.withResolvers<void>();
	const idle = DeliveryAdmission.shared.snapshot();
	let active = 0;
	let maximum = 0;
	let entered = 0;
	let originalSignal: AbortSignal | undefined;
	let cancellations = 0;
	let timedOut = false;
	const watchdog = setTimeout(() => {
		timedOut = true;
		gate.resolve();
	}, 90_000);
	const heap: number[] = [];
	const listeners = new Set<symbol>();
	const peakListeners: number[] = [];
	const confirmed: string[] = [];
	try {
		for (let cycle = 0; cycle <= cycles; cycle++) {
			const broker = openBroker(fixture.deployment, 1);
			const probe = new FakeProbe();
			const app = new Flume({
				namespace,
				broker: observeLifetimes(broker, listeners),
				probe,
				clock: new SystemClock(),
				codec: new JsonCodec(),
			});
			const siblingPayloads: unknown[] = [];
			const recovered = new Map<string, unknown>();
			app.on(held, {
				async handle(event, { signal }) {
					entered++;
					active++;
					maximum = Math.max(maximum, active);
					try {
						if (event.payload === "original" && !originalSignal) {
							originalSignal = signal;
							signal.addEventListener("abort", () => cancellations++, {
								once: true,
							});
							await gate.promise;
						} else recovered.set(event.id, event.payload);
					} finally {
						active--;
					}
				},
			});
			app.on(sibling, {
				async handle(event) {
					siblingPayloads.push(event.payload);
				},
			});
			try {
				await broker.connect();
				await app.start();
				assert.equal(listeners.size, 3);
				peakListeners.push(listeners.size);
				const sentinel = String(cycle);
				await app.emit("held", cycle === 0 ? "original" : sentinel);
				if (cycle === 0)
					await eventually(async () => assert.ok(originalSignal));
				await app.emit("sibling", sentinel);
				await eventually(async () =>
					assert.ok(
						probe.processedCalls.some((call) => call.sub.topic === "sibling"),
					),
				);
				assert.deepEqual(siblingPayloads, [sentinel]);
				confirmed.push(sentinel);
				assert.equal(
					entered,
					1,
					"a second host entered while the original was still running",
				);
				assert.equal(active, 1);
				if (cycle === cycles) {
					gate.resolve();
					await eventually(async () => {
						const payloads = new Set(recovered.values());
						for (let queued = 1; queued <= cycles; queued++)
							assert.ok(
								payloads.has(String(queued)),
								`queued delivery ${queued} has not entered`,
							);
						assert.ok(
							probe.processedCalls.filter((call) => call.sub.topic === "held")
								.length >= recovered.size,
						);
					});
				}
			} finally {
				try {
					await app.stop();
				} finally {
					await broker.close();
				}
			}
			assert.ok(
				originalSignal?.aborted,
				"stopping must cancel the outstanding handler",
			);
			await eventually(async () => {
				const snapshot = DeliveryAdmission.shared.snapshot();
				assert.equal(snapshot.bindings, idle.bindings);
				assert.equal(snapshot.slots, idle.slots + Number(cycle < cycles));
				assert.equal(snapshot.waiters, idle.waiters);
			});
			assert.equal(listeners.size, 0);
			global.gc?.();
			await setImmediate();
			heap.push(process.memoryUsage().heapUsed);
		}
		assert.equal(
			timedOut,
			false,
			"the original handler had to be released by the scenario timeout",
		);
		assert.equal(cancellations, 1);
		assert.equal(maximum, 1);
		assert.deepEqual(DeliveryAdmission.shared.snapshot(), idle);
		assert.ok(originalSignal);
		const listenersAfterStop = getEventListeners(
			originalSignal,
			"abort",
		).length;
		assert.equal(listenersAfterStop, 0);
		console.log(
			JSON.stringify({
				system: fixture.deployment.system,
				confirmed,
				maximum,
				heap,
				peakListeners,
				listenersAfterStop,
				admissionAfterStop: DeliveryAdmission.shared.snapshot(),
			}),
		);
	} finally {
		clearTimeout(watchdog);
		gate.resolve();
		await fixture.close();
	}
}

async function run() {
	assert.ok(global.gc, "run the qualification with --expose-gc");
	await qualify(await provisionRedis(declaration, redisUrl, redisAdminUrl));
	await qualify(
		await provisionNats(declaration, natsRuntime, natsAdmin, 8 * 1024 ** 2),
	);
}

void run().catch(reportFailure);
