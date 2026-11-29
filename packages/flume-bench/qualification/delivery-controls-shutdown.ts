import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import {
	type Broker,
	type DeliveredMessage,
	Flume,
	JsonCodec,
	PublishOutcomeError,
	SystemClock,
} from "@joaofnds/flume";
import { FakeProbe } from "@joaofnds/flume/testing";
import { RedisAddresses } from "@joaofnds/flume-redis";
import { createClient } from "redis";
import { redisAdminUrl } from "../benchmark/bench-endpoints";
import { type ControlLab, frame } from "./delivery-controls-lab";
import { bounded } from "./workload-fleet";

export async function shutdownRollback(lab: ControlLab, id: number) {
	const raw = await lab.broker("shutdown");
	const observations = [];
	const sub = lab.subscription("complete");
	await lab.publish(id);
	const pending = await lab.native(id, false);
	for (const fault of ["late-prepare", "failed-prepare"] as const) {
		const held = Promise.withResolvers<void>(),
			release = Promise.withResolvers<void>();
		const prepared: string[] = [],
			retired: string[] = [],
			activated: string[] = [];
		const failure = new Error("injected second preparation failure");
		const broker: Broker = {
			lifetime: raw.lifetime,
			publish: raw.publish.bind(raw),
			consume: raw.consume.bind(raw),
			async prepare(binding, deliver, signal) {
				if (binding.name === "audit" && fault === "failed-prepare") {
					held.resolve();
					await release.promise;
					throw failure;
				}
				const native = await raw.prepare(binding, deliver, signal);
				prepared.push(binding.name);
				if (binding.name === "audit") {
					held.resolve();
					await release.promise;
				}
				return {
					lifetime: native.lifetime,
					activate: async () => {
						activated.push(binding.name);
						await native.activate();
					},
					stop: async () => {
						await native.stop();
						retired.push(binding.name);
					},
				};
			},
		};
		const app = new Flume({
			broker,
			namespace: "ingress",
			codec: new JsonCodec(),
			clock: new SystemClock(),
			probe: new FakeProbe(),
		});
		let calls = 0;
		const states = ["complete", "audit"].map((name) =>
			app.on(lab.manifest.member(lab.topic, { namespace: "ingress", name }), {
				async handle() {
					calls++;
				},
			}),
		);
		const startup = app.start();
		const rejection = assert.rejects(
			startup,
			fault === "failed-prepare" ? (e) => e === failure : () => true,
		);
		let stopCompletions = 0;
		try {
			await bounded(
				held.promise,
				5000,
				"second preparation was never acquired",
			);
			await lab.native(id, false);
			await assert.rejects(app.start(), { name: "WorkerAlreadyStartedError" });
			if (fault === "late-prepare") {
				const joins = [app.stop(), app.stop()].map((p) =>
					p.then(() => {
						stopCompletions++;
					}),
				);
				await setImmediate();
				assert.equal(stopCompletions, 0);
				release.resolve();
				await Promise.all(joins);
			} else release.resolve();
			await rejection;
			assert.deepEqual(retired.toSorted(), prepared.toSorted());
			assert.deepEqual(activated, []);
			assert.equal(calls, 0);
			assert.ok(
				states.every((state) =>
					["terminal", "stopped"].includes(state.state.status),
				),
			);
			await lab.native(id, false);
			observations.push({
				fault,
				prepared,
				retired,
				activated,
				calls,
				stopCompletions,
			});
		} finally {
			release.resolve();
			await app.stop();
		}
	}
	const next = await raw.consume(sub, async (m) => {
		lab.commit(m, "successor");
		await m.ack();
	});
	try {
		const recovered = await lab.native(id, true);
		const effects = lab.effects(id);
		assert.equal(effects[0]?.owner, "successor");
		await lab.reconcile(id, "healthy");
		return { attempts: observations, pending, recovered, effects };
	} finally {
		await next.stop();
	}
}

export async function redisHardLimit(lab: ControlLab, id: number) {
	const admin = createClient({
		url: redisAdminUrl,
		RESP: 2,
		socket: { reconnectStrategy: false },
	});
	await admin.connect();
	try {
		const keys = new RedisAddresses(lab.manifest.generation),
			stream = keys.stream(lab.topic);
		const profile = await admin.configGet(["maxmemory", "maxmemory-policy"]);
		assert.equal(profile.maxmemory, String(1024 ** 3));
		assert.equal(profile["maxmemory-policy"], "noeviction");
		const before = await admin.xLen(stream);
		const held = Promise.withResolvers<DeliveredMessage>(),
			done = Promise.withResolvers<void>();
		const raw = await lab.broker("pressure");
		const handle = await raw.consume(
			lab.subscription("complete"),
			async (msg) => {
				held.resolve(msg);
				await done.promise;
				lab.commit(msg, "pressure");
				await msg.ack();
			},
		);
		try {
			await lab.publish(id);
			await bounded(held.promise, 5000, "missing held original");
			await lab.native(id, false);
			await admin.configSet("maxmemory", "1048576");
			let limit: number,
				usedBytes: number,
				nativeError = "";
			try {
				limit = Number((await admin.configGet("maxmemory")).maxmemory);
				usedBytes = Number(
					/^used_memory:(\d+)/m.exec(await admin.info("memory"))?.[1],
				);
				assert.ok(usedBytes > limit);
				await assert.rejects(
					lab.producer.publish(lab.topic, frame(id + 1)),
					(error) => {
						if (!(
							error instanceof PublishOutcomeError &&
							error.outcome === "rejected" &&
							error.cause instanceof Error
						))
							return false;
						nativeError = error.cause.message.split(" ")[0];
						return nativeError === "OOM";
					},
				);
				assert.equal(await admin.xLen(stream), before + 1);
				done.resolve();
				await lab.native(id, true);
				assert.equal(lab.effects(id).length, 1);
			} finally {
				await admin.configSet("maxmemory", profile.maxmemory);
			}
			await lab.publish(id + 2);
			await lab.native(id + 2, true);
			const after = await admin.xLen(stream);
			assert.equal(after, before + 2);
			assert.equal(lab.effects(id + 1).length, 0);
			assert.equal(lab.effects(id + 2).length, 1);
			return {
				limit,
				usedBytes,
				policy: profile["maxmemory-policy"],
				nativeError,
				heldSettled: id,
				rejected: id + 1,
				resumed: id + 2,
				before,
				after,
			};
		} finally {
			done.resolve();
			await handle.stop();
		}
	} finally {
		await admin.close();
	}
}
