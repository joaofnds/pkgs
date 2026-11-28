import assert from "node:assert/strict";
import type { GenerationIntent } from "@joaofnds/flume/operator";
import type { Endpoints } from "./redis-generation-domain";

interface Activation {
	operationId: string;
	from: string | null;
	to: string;
}
interface Head {
	authority: string;
	active: Activation | null;
	pending: (Activation & { attempt: string }) | null;
}

export const activationKey = "flume-operator:activation";
const operation = ({
	operationId,
	from,
	to,
}: GenerationIntent): Activation => ({ operationId, from, to });
const matches = (a: Activation | null, b: GenerationIntent) =>
	a?.operationId === b.operationId && a.from === b.from && a.to === b.to;

export class RedisGenerationWitness {
	constructor(private readonly servers: Endpoints) {}
	async initialize(authority: string) {
		const value = JSON.stringify({
			authority,
			active: null,
			pending: null,
		} satisfies Head);
		await this.servers.run("primary", async (client) => {
			assert.equal(
				await client.set(activationKey, value, { condition: "NX" }),
				"OK",
				"fixture deployment already owns a native activation witness",
			);
			assert.deepEqual(
				await client.sendCommand(["WAITAOF", "1", "1", "5000"]),
				[1, 1],
			);
		});
		await this.observe(authority);
	}
	async observe(authority: string): Promise<Head> {
		const [primary, replica] = await Promise.all(
			(["primary", "replica"] as const).map((node) =>
				this.servers.run(node, (c) => c.get(activationKey)),
			),
		);
		assert.ok(primary, "Redis activation witness missing");
		assert.equal(
			replica,
			primary,
			"Redis activation witness differs across promotion candidates",
		);
		const state = JSON.parse(primary) as Head;
		assert.equal(
			state.authority,
			authority,
			"Redis activation witness authority differs",
		);
		return state;
	}
	private async update<T>(
		intent: GenerationIntent,
		decide: (head: Head) => { write?: Head; result: T },
	): Promise<T> {
		const result = await this.servers.run("primary", async (client) => {
			await client.watch(activationKey);
			try {
				const current = await client.get(activationKey);
				assert.ok(current, "Redis activation witness missing");
				const head = JSON.parse(current) as Head;
				assert.equal(
					head.authority,
					intent.authority,
					"Redis activation witness authority differs",
				);
				const { write, result } = decide(head);
				if (write) {
					assert.deepEqual(
						await client
							.multi()
							.set(activationKey, JSON.stringify(write))
							.exec(),
						["OK"],
					);
					assert.deepEqual(
						await client.sendCommand(["WAITAOF", "1", "1", "5000"]),
						[1, 1],
					);
				}
				return result;
			} finally {
				await client.unwatch();
			}
		});
		await this.observe(intent.authority);
		return result;
	}
	reserve(
		intent: GenerationIntent,
		attempt: string,
	): Promise<"reserved" | "active"> {
		return this.update<"reserved" | "active">(intent, (head) => {
			if (matches(head.active, intent) && head.pending === null)
				return { result: "active" };
			assert.equal(
				head.active?.to ?? null,
				intent.from,
				"native predecessor differs",
			);
			if (head.pending) {
				assert.ok(
					matches(head.pending, intent),
					"another native activation is reserved",
				);
			}
			return {
				write: { ...head, pending: { ...operation(intent), attempt } },
				result: "reserved",
			};
		});
	}
	async commit(intent: GenerationIntent, attempt: string) {
		await this.update(intent, (head) => {
			if (matches(head.active, intent) && head.pending === null)
				return { result: undefined };
			assert.ok(
				matches(head.pending, intent) && head.pending?.attempt === attempt,
				"native activation reservation differs",
			);
			assert.equal(
				head.active?.to ?? null,
				intent.from,
				"native predecessor differs",
			);
			return {
				write: { ...head, active: operation(intent), pending: null },
				result: undefined,
			};
		});
	}
	async verifyActive(intent: GenerationIntent) {
		const head = await this.observe(intent.authority);
		assert.ok(
			head.pending === null && matches(head.active, intent),
			"native active generation differs",
		);
	}
}
