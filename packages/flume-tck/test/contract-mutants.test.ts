import { describe, expect, it } from "bun:test";
import { stripVTControlCharacters } from "node:util";
import {
	Broker,
	ConsumerLifetime,
	type DeliveredMessage,
	PreparedConsumer,
	Topic,
} from "@joaofnds/flume";
import { LossyNetwork } from "@joaofnds/flume-test-support";
import { brokerContractTests } from "../src";
import { ContractFixture } from "../src/contract-fixture";
import { MemoryBrokerNetwork, Mutation } from "./fixtures/memory-broker";

const fixture = `${__dirname}/fixtures/contract.ts`;
const competing = "splits work across competing consumers in the same group";

const mutations = [
	[
		"lossy",
		"redelivers an unsettled message to a surviving consumer",
		"surviving consumer did not receive the unsettled message",
	],
	[
		"lossy",
		"redelivers after a delivery callback rejects",
		"rejected delivery was not retried",
	],
	[
		"all-to-one",
		competing,
		"consumer B did not receive an event while A was held",
	],
	[
		"later-duplicate",
		competing,
		"competing deliveries through the quiet window",
	],
	[
		"later-duplicate",
		"processes a published event exactly once",
		"unexpected delivery after successful processing",
	],
	[
		"later-duplicate",
		"delivers every event to each independent subscription",
		"first subscription",
	],
	[
		"later-duplicate",
		"delivers every event to each instance's own broadcast group",
		"first broadcast instance",
	],
	[
		"missing-stop",
		"delivers nothing more once the running consumer is stopped",
		"delivery observed after stop",
	],
	[
		"missing-stop",
		"settles successive deliveries across worker lifetimes on one broker",
		"successor did not settle its delivery",
	],
	[
		"late-history",
		"does not deliver events published before a startFrom:new subscription",
		"historical record during the quiet window",
	],
	[
		"enroll-at-attach",
		"retains events published after enrollment while a new subscriber is offline",
		"enrollment boundary moved at attach",
	],
] as const;

async function runContract(mutation: Mutation | "lossy", testPattern = "") {
	const child = Bun.spawn(
		[process.execPath, "test", "--timeout=1500", "-t", testPattern, fixture],
		{
			env: { ...process.env, FLUME_TCK_MUTATION: mutation, NO_COLOR: "1" },
			stderr: "pipe",
			stdout: "ignore",
			timeout: 3_500,
			killSignal: "SIGKILL",
		},
	);
	const [status, output] = await Promise.all([
		child.exited,
		new Response(child.stderr).text(),
	]);
	return { status, output: stripVTControlCharacters(output) };
}

describe(brokerContractTests, () => {
	it("accepts the healthy in-process broker", async () => {
		const result = await runContract("healthy");

		expect(result.output, "contract cases registered").toMatch(/\b20 pass\b/);
		expect(result.status).toBe(0);
	});

	it("preserves source-bound parking in the intentionally lossy broker", async () => {
		const result = await runContract(
			"lossy",
			"parks only through the current delivery",
		);
		expect(result.output).toMatch(/\b1 pass\b/);
		expect(result.status).toBe(0);
	});
	it.each(["healthy", "lossy"] as const)(
		"refuses an old NACK and retries a current NACK in the %s network",
		async (mode) => {
			const memory = new MemoryBrokerNetwork("healthy");
			const lossy = new LossyNetwork();
			const fixture = new ContractFixture({
				makeBroker: async () =>
					mode === "healthy"
						? memory.connect()
						: { ...lossy.broker("worker"), async close() {} },
				closeBroker: (b) => b.close(),
				capabilities: {
					redelivery: true,
					redrive: false,
					startFromBeginning: true,
					broadcast: false,
				},
			});
			try {
				const topic = new Topic("in-process");
				await fixture.deploy(topic.name, [{ name: "worker" }]);
				const b = await fixture.broker();
				let stale: DeliveredMessage | undefined;
				const first = await fixture.consume(b, topic, "worker", async (m) => {
					stale = m;
				});
				await b.publish(topic, Uint8Array.of(1));
				await fixture.waitFor(() => stale !== undefined);
				await first.stop();
				if (!stale) throw new Error("original delivery missing");
				const attempts: number[] = [];
				await fixture.consume(b, topic, "worker", async (m) => {
					if (m.body[0] === 2) {
						attempts.push(m.deliveryCount);
						if (m.deliveryCount === 1) {
							await m.nack();
							return;
						}
					}
					await m.ack();
				});
				await expect(stale.nack()).rejects.toMatchObject({
					name: "SettlementUnconfirmedError",
				});
				await b.publish(topic, Uint8Array.of(2));
				await fixture.waitFor(() => attempts.length >= 2);
				expect(attempts).toEqual([1, 2]);
			} finally {
				await fixture.close();
			}
		},
	);
	it.each(mutations)(
		"rejects the %s broker in %s",
		async (mutation, testName, failure) => {
			const result = await runContract(mutation, testName);

			expect(result.output).toContain(failure);
			expect(result.output).toContain(
				`broker contract: ${mutation} > ${testName}`,
			);
			expect(result.output).toMatch(/\b1 fail\b/);
			expect(result.output).not.toContain("broker contract cleanup failed");
			expect(result.status).toBe(1);
		},
	);

	it("records a seed that reproduces the historical loss within one scheduled fault", async () => {
		const setting = process.env.FLUME_TCK_SEED ?? "17";
		const seed = Number(setting);
		if (!Number.isSafeInteger(seed) || seed < 0 || seed > 0xffff_ffff) {
			throw new Error("FLUME_TCK_SEED must be an unsigned 32-bit integer");
		}

		const sample = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
		const [, testName, failure] = mutations[sample >>> 31];
		const result = await runContract("lossy", testName);

		expect(result.output, `seed ${seed}`).toContain(failure);
		expect(result.status).toBe(1);
		console.log(`historical loss replay seed: ${seed}`);
	});

	it("rejects a missing redrive hook when redelivery is disabled", () => {
		const network = new MemoryBrokerNetwork("healthy");

		expect(() =>
			brokerContractTests("invalid fixture", {
				capabilities: {
					redelivery: false,
					startFromBeginning: false,
					broadcast: false,
					redrive: true,
				},
				makeBroker: async () => network.connect("none"),
				closeBroker: (broker) => broker.close(),
			}),
		).toThrow(
			"capabilities.redrive is true but no redrive() hook was provided",
		);
	});
});

describe(ContractFixture, () => {
	it("closes a late consumer handle from a Flume start after fixture cleanup", async () => {
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<PreparedConsumer>();
		const observed: string[] = [];
		const broker: Broker = {
			lifetime: new ConsumerLifetime(),
			async publish() {},
			async consume() {
				throw new Error("unexpected consume");
			},
			prepare: async () => {
				entered.resolve();
				return release.promise;
			},
		};
		const fixture = new ContractFixture({
			makeBroker: async () => broker,
			closeBroker: async () => {
				observed.push("close");
			},
			capabilities: {
				redelivery: false,
				startFromBeginning: false,
				broadcast: false,
				redrive: false,
			},
		});
		await fixture.deploy("topic", [
			{ name: "consumer", namespace: fixture.namespace },
		]);
		const app = fixture.flume(await fixture.broker());
		app.on("topic", "consumer", { async handle() {} });
		const started = app.start();
		await entered.promise;

		const closing = fixture.close();
		release.resolve({
			lifetime: new ConsumerLifetime(),
			async activate() {
				throw new Error("late activation");
			},
			async stop() {
				observed.push("stop");
			},
		});

		await expect(started).rejects.toThrow(
			"consumer completed after fixture closed",
		);
		await closing;
		expect(observed).toEqual(["stop", "close"]);
	});
});
