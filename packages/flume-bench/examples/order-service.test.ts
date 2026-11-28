import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { it } from "node:test";
import type { Topic } from "@joaofnds/flume";
import type { ReplayAttempt } from "@joaofnds/flume/operator";
import { OrderService } from "./order-service";

const service = require.resolve("./order-service");
function child(directory: string, expression: string) {
	return [
		"-e",
		`const {OrderService}=require(process.argv[1]);const host=new OrderService(process.argv[2]);${expression}`,
		service,
		directory,
	];
}

it("relays a committed order after process death and records each subscribed effect once across competing processes", async () => {
	const directory = mkdtempSync(join(tmpdir(), "flume-order-service-"));
	try {
		const created = spawnSync(
			process.execPath,
			child(
				directory,
				'host.placeOrder("17",new Date(42)); process.kill(process.pid,"SIGKILL");',
			),
			{ timeout: 5000 },
		);
		assert.equal(created.signal, "SIGKILL");
		const host = new OrderService(directory);
		const [order] = host.outbox.page();
		assert.equal(order.state, "pending");
		const sends: string[] = [];
		await host.relay({
			async sendLive(topic, attempt) {
				await attempt.submit(() => {
					sends.push(topic.name);
					return {
						outcome: Promise.resolve("confirmed"),
						retired: Promise.resolve(),
					};
				});
			},
		});
		assert.deepEqual(sends, ["orders.placed"]);
		assert.equal(host.outbox.get(order.id)?.state, "confirmed");
		const competing = () =>
			new Promise<number | null>((resolve, reject) => {
				const proc = spawn(
					process.execPath,
					child(
						directory,
						`host.recordAction("ship",${JSON.stringify(order.eventId)},"17");`,
					),
					{ stdio: "inherit", timeout: 5000 },
				);
				proc.once("error", reject);
				proc.once("exit", resolve);
			});
		assert.deepEqual(await Promise.all([competing(), competing()]), [0, 0]);
		assert.equal(host.recordAction("audit", order.eventId, "17"), true);
		assert.equal(host.recordAction("ship", order.eventId, "17"), false);
		using reader = new DatabaseSync(host.outbox.statePath);
		assert.deepEqual(
			reader
				.prepare(
					"SELECT effect,COUNT(*) AS n FROM order_actions GROUP BY effect ORDER BY effect",
				)
				.all()
				.map((row) => ({ ...row })),
			[
				{ effect: "audit", n: 1 },
				{ effect: "ship", n: 1 },
			],
		);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});

it("rolls back the order when the outbox is full and the receipt when the business effect fails", () => {
	const directory = mkdtempSync(join(tmpdir(), "flume-order-rollback-"));
	try {
		const host = new OrderService(directory, { maxPending: 1 });
		const first = host.placeOrder("17", new Date(42));
		assert.throws(() => host.placeOrder("18", new Date(42)), /capacity/);
		using reader = new DatabaseSync(host.outbox.statePath);
		assert.deepEqual(
			reader
				.prepare("SELECT id FROM orders ORDER BY id")
				.all()
				.map((row) => row.id),
			["17"],
		);
		reader.exec(
			"CREATE TRIGGER refuse_ship BEFORE INSERT ON order_actions BEGIN SELECT RAISE(ABORT,'ship refused'); END;",
		);
		assert.throws(
			() => host.recordAction("ship", first.eventId, "17"),
			/ship refused/,
		);
		assert.deepEqual(
			reader.prepare("SELECT * FROM order_effect_receipts").all(),
			[],
		);
		reader.exec("DROP TRIGGER refuse_ship");
		assert.equal(host.recordAction("ship", first.eventId, "17"), true);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});

it("reports uncovered restored positions before a replacement consumer starts", () => {
	const directory = mkdtempSync(join(tmpdir(), "flume-order-restore-"));
	try {
		const host = new OrderService(directory);
		const { eventId } = host.placeOrder("17", new Date(42));
		const saved = {
			generation: "previous",
			position: "1",
			effect: "ship",
			orderId: "17",
			eventId,
		} as const;
		assert.deepEqual(host.uncovered([saved]), [saved]);
		host.recordAction("ship", eventId, "17");
		assert.deepEqual(host.uncovered([saved]), []);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});

it("rolls back a process killed during effect commit and exposes the duplicate from a split receipt transaction", () => {
	const directory = mkdtempSync(join(tmpdir(), "flume-order-effect-crash-"));
	try {
		const host = new OrderService(directory);
		const { eventId } = host.placeOrder("17", new Date(42));
		const kill = "process.kill(process.pid,'SIGKILL')";
		const killBeforeCommit = `const proto=require('node:sqlite').DatabaseSync.prototype;
			const original=proto.exec; proto.exec=function(sql) {
				if(sql==="COMMIT") ${kill};
				return original.call(this,sql);
			}; host.recordAction("ship",${JSON.stringify(eventId)},"17");`;
		const splitReceipt = `const db=new (require('node:sqlite').DatabaseSync)(host.outbox.statePath);
			db.prepare("INSERT INTO order_actions(effect,event_id,order_id) VALUES (?,?,?)").run("audit",${JSON.stringify(eventId)},"17"); ${kill};`;
		for (const script of [killBeforeCommit, splitReceipt]) {
			assert.equal(
				spawnSync(process.execPath, child(directory, script), { timeout: 5000 })
					.signal,
				"SIGKILL",
			);
		}
		for (const effect of ["ship", "audit"] as const)
			host.recordAction(effect, eventId, "17");
		using db = new DatabaseSync(host.outbox.statePath);
		const count = db.prepare(
			"SELECT COUNT(*) AS n FROM order_actions WHERE effect=?",
		);
		assert.equal(count.get("ship")?.n, 1);
		assert.equal(count.get("audit")?.n, 2);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});

for (const quota of ["count", "bytes"] as const) {
	it(`commits exactly one order when competing admissions race for the final ${quota} capacity`, async () => {
		const directory = mkdtempSync(join(tmpdir(), "flume-order-admission-"));
		try {
			const host = new OrderService(
				directory,
				quota === "count" ? { maxPending: 1 } : { maxBytes: 512 },
			);
			const applicants = ["17", "18"].map((id) => {
				const script = `process.send("ready"); process.once("message", () => {
					try { host.placeOrder("${id}",new Date(42)); } catch (err) {
						if(!err.message.includes("capacity exhausted")) throw err;
						process.exitCode=2;
					} finally { process.disconnect(); }
				});`;
				const proc = spawn(process.execPath, child(directory, script), {
					stdio: ["ignore", "ignore", "inherit", "ipc"],
					timeout: 5000,
					killSignal: "SIGKILL",
				});
				const exit = once(proc, "exit");
				return {
					proc,
					exit,
					ready: Promise.race([
						once(proc, "message").then(([msg]) => assert.equal(msg, "ready")),
						exit.then(() => assert.fail("applicant exited before release")),
					]),
				};
			});
			try {
				await Promise.all(applicants.map((a) => a.ready));
				for (const { proc } of applicants) proc.send("admit");
				const exits = await Promise.all(applicants.map((a) => a.exit));
				assert.deepEqual(exits.map(([code]) => code).sort(), [0, 2]);
			} finally {
				for (const { proc } of applicants)
					if (proc.exitCode === null && !proc.signalCode) proc.kill("SIGKILL");
				await Promise.allSettled(applicants.map((a) => a.exit));
			}
			const entries = host.outbox.page();
			assert.equal(entries.length, 1);
			using db = new DatabaseSync(host.outbox.statePath);
			assert.deepEqual(
				db
					.prepare("SELECT id FROM orders")
					.all()
					.map((row) => row.id),
				[entries[0].requestId],
			);
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	});
}

for (const plan of [
	{ name: "default", policy: undefined, delays: [500, 2000, 2000, 8000, 8000] },
	{
		name: "capped",
		policy: { maxAttempts: 4, retryDelay: { initialMs: 20, maximumMs: 30 } },
		delays: [10, 30, 15, 30],
	},
]) {
	it(`recovers the ${plan.name} outbox reservation and jitter schedule through exhaustion`, async () => {
		const directory = mkdtempSync(join(tmpdir(), "flume-order-schedule-"));
		try {
			let now = 4000,
				sample = 0;
			const clock = { now: () => now, random: () => sample };
			const host = new OrderService(directory, plan.policy, clock);
			const order = host.placeOrder("17", new Date(42));
			let submissions = 0;
			const network = {
				async sendLive(_topic: Topic, attempt: ReplayAttempt) {
					await attempt.submit(() => {
						submissions++;
						return {
							outcome: Promise.resolve("unknown" as const),
							retired: Promise.resolve(),
						};
					});
				},
			};
			for (const [i, spacing] of plan.delays.entries()) {
				const previous = now;
				const relay = new OrderService(directory, undefined, clock);
				sample = i % 2 ? 1 - Number.EPSILON : 0;
				assert.equal(await relay.relay(network), 1);
				const receipt = relay.outbox.get(order.id);
				assert.equal(receipt?.attempts, i + 1);
				assert.equal(receipt?.nextEligibleAt, previous + spacing);
				now += spacing - 1;
				assert.equal(
					await new OrderService(directory, undefined, clock).relay(network),
					0,
				);
				now++;
			}
			const restarted = new OrderService(directory, undefined, clock);
			assert.equal(await restarted.relay(network), 0);
			assert.equal(submissions, plan.delays.length);
			const exhausted = restarted.outbox.get(order.id);
			assert.ok(
				exhausted?.body &&
					exhausted.state === "exhausted" &&
					exhausted.lastOutcome === "unknown",
			);
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	});
}
