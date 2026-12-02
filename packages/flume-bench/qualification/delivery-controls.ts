import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { type DeliveredMessage } from "@joaofnds/flume";
import { type ControlLab, setup } from "./delivery-controls-lab";
import { redisHardLimit, shutdownRollback } from "./delivery-controls-shutdown";
import { reportFailure } from "./failure-report";
import { eventually } from "./local-broker-lab";
import { recordObservation } from "./observations";
import { bounded } from "./workload-fleet";

type Violation =
	"lost-effect" | "later-duplicate" | "missing-stop" | "all-to-one";
function verdict(
	rows: ReturnType<ControlLab["effects"]>,
	position: string,
	owner?: string,
): Violation | "healthy" {
	for (const row of rows)
		assert.equal(
			row.position,
			position,
			"receipt refers to a different native delivery",
		);
	if (!rows.length) return "lost-effect";
	if (rows.length > 1) return "later-duplicate";
	if (owner && rows[0].owner !== owner)
		return owner === "successor" ? "missing-stop" : "all-to-one";
	return "healthy";
}
async function controls(lab: ControlLab, seed: number) {
	const sub = lab.subscription("complete"),
		a = await lab.broker("first"),
		b = await lab.broker("second");
	const controls: {
		detector: string;
		cut: string;
		id: number;
		position: string;
		settled: boolean | undefined;
		effects: ReturnType<ControlLab["effects"]>;
		verdict: Violation | "healthy";
	}[] = [];
	let ordinal = seed % 99000;
	const cuts = seed & 1 ? [false, true] : [true, false];
	async function observe(
		id: number,
		expected: Violation | "healthy",
		cut: string,
		owner?: string,
	) {
		const native = await lab.native(id, true),
			effects = lab.effects(id);
		assert.equal(
			verdict(effects, native.position, owner),
			expected,
			`seed ${seed}, event ${id}, expected ${expected}`,
		);
		const detector = await lab.reconcile(
			id,
			expected === "lost-effect" || expected === "later-duplicate"
				? expected
				: "healthy",
		);
		controls.push({ id, ...native, effects, verdict: expected, detector, cut });
	}
	// Withhold the host commit on the original delivery. The lossy transport
	// advances the native cursor before its consumer abandons the delivery.
	for (const lose of cuts) {
		await lab.noWaiting();
		const id = ++ordinal,
			first = Promise.withResolvers<DeliveredMessage>();
		const cut = Promise.withResolvers<void>();
		const exited = Promise.withResolvers<void>();
		const old = await a.consume(sub, async (msg) => {
			first.resolve(msg);
			await cut.promise;
			exited.resolve();
			if (!(seed & 1)) throw new Error("injected rejected callback");
		});
		try {
			await lab.publish(id);
			const msg = await bounded(
				first.promise,
				5000,
				"original was never delivered",
			);
			await lab.native(id, false);
			if (lose) await msg.ack();
			cut.resolve();
			await exited.promise;
		} finally {
			cut.resolve();
			await old.stop();
		}
		const recovered = Promise.withResolvers<void>(),
			initial = await first.promise;
		const next = await b.consume(sub, async (m) => {
			lab.commit(m, "successor");
			await m.ack();
			if (m.id === initial.id) recovered.resolve();
		});
		try {
			// A successor sentinel proves the lane is running even when the missing original was acknowledged.
			const sentinel = ++ordinal;
			await lab.publish(sentinel);
			if (!lose)
				await bounded(
					recovered.promise,
					45000,
					"successor did not recover the unsettled original",
				);
			await lab.native(sentinel, true);
			await observe(id, lose ? "lost-effect" : "healthy", "source-abandon");
			await observe(sentinel, "healthy", "successor-sentinel", "successor");
		} finally {
			await next.stop();
		}
	}
	for (const duplicate of cuts) {
		await lab.noWaiting();
		const id = ++ordinal;
		const delivered = Promise.withResolvers<DeliveredMessage>();
		const repeat = Promise.withResolvers<void>(),
			finished = Promise.withResolvers<void>();
		const host = (msg: DeliveredMessage) => lab.commit(msg, "first");
		const handle = await a.consume(sub, async (msg) => {
			host(msg);
			await msg.ack();
			delivered.resolve(msg);
			if (duplicate) {
				await repeat.promise;
				await delay(35);
				host(msg);
			}
			finished.resolve();
		});
		try {
			await lab.publish(id);
			await bounded(delivered.promise, 5000, "initial effect never committed");
			await lab.native(id, true);
			repeat.resolve();
			await bounded(finished.promise, 5000, "late dispatch never completed");
			await observe(id, duplicate ? "later-duplicate" : "healthy", "after-ack");
		} finally {
			repeat.resolve();
			await handle.stop();
		}
	}
	for (const ignoreStop of cuts) {
		await lab.noWaiting();
		const id = ++ordinal;
		const handle = await a.consume(sub, async (m) => {
			lab.commit(m, "stopped");
			await m.ack();
		});
		try {
			await (ignoreStop ? Promise.resolve() : handle.stop());
			await lab.publish(id);
			if (ignoreStop) await lab.native(id, true);
			else await lab.native(id, false);
			const next = await b.consume(sub, async (m) => {
				lab.commit(m, "successor");
				await m.ack();
			});
			try {
				await observe(
					id,
					ignoreStop ? "missing-stop" : "healthy",
					"after-stop",
					"successor",
				);
			} finally {
				await next.stop();
			}
		} finally {
			await handle.stop();
		}
	}
	for (const allToOne of cuts) {
		await lab.noWaiting();
		const first = ++ordinal,
			other = ++ordinal,
			held = Promise.withResolvers<void>(),
			release = Promise.withResolvers<void>();
		const old = await a.consume(sub, async (m) => {
			held.resolve();
			await release.promise;
			lab.commit(m, "first");
			await m.ack();
		});
		try {
			await lab.publish(first);
			await bounded(held.promise, 5000, "first contender did not enter");
			const second = await b.prepare(sub, async (m) => {
				lab.commit(m, "second");
				await m.ack();
			});
			try {
				// The all-to-one scheduler registers B but never dispatches to it.
				if (!allToOne) await second.activate();
				await lab.publish(other);
				if (allToOne) {
					await lab.native(other, false);
					assert.deepEqual(lab.effects(other), []);
				} else
					await eventually(async () =>
						assert.equal(lab.effects(other)[0]?.owner, "second"),
					);
				release.resolve();
				await observe(first, "healthy", "held-first");
				await observe(
					other,
					allToOne ? "all-to-one" : "healthy",
					"held-second",
					"second",
				);
			} finally {
				release.resolve();
				await second.stop();
			}
		} finally {
			release.resolve();
			await old.stop();
		}
	}
	return controls;
}
async function main() {
	const defaultSeed = process.versions.node.split(".")[0] === "24" ? 17 : 28;
	const seed = Number(process.env.FLUME_TCK_SEED ?? defaultSeed);
	assert.ok(
		Number.isSafeInteger(seed) && seed >= 0 && seed <= 0xffffffff,
		"seed must be an unsigned 32-bit integer",
	);
	for (const system of ["redis", "nats"] as const) {
		await using cleanup = new AsyncDisposableStack();
		const lab = await setup(system, cleanup);
		const observations = await controls(lab, seed);
		await lab.noWaiting();
		const shutdown = await shutdownRollback(lab, (seed % 99000) + 21);
		const dial = await lab.closeDuringDial();
		const oom =
			system === "redis"
				? await redisHardLimit(lab, (seed % 99000) + 24)
				: undefined;
		recordObservation({
			type: "delivery-controls",
			adapter: system,
			node: process.versions.node,
			seed,
			sourceCut: seed & 1 ? "abandoned" : "callback-rejected",
			dial,
			nativeProfile: lab.profile,
			observations,
			shutdown,
			oom,
		});
	}
}
void main().catch(reportFailure);
