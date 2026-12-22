import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import {
	SweepRefusedError,
	SystemClock,
	SystemRandom,
	Topic,
} from "@joaofnds/flume";
import { createFlumeInstance, FakeClock } from "@joaofnds/flume/testing";
import { pollUntil } from "@joaofnds/flume-test-support";
import {
	ACKNOWLEDGED_TRIM_PERIOD_MS,
	AcknowledgedTrim,
} from "../src/acknowledged-trim";
import { createConnection, RedisConnection } from "../src/redis-connection";
import { acknowledgedTrimKey, topicStreamKey } from "../src/redis-keys";
import { brokerUrl } from "./broker-url";
import { intercepting } from "./intercepting";

const systemClock = new SystemClock();
const random = new SystemRandom();

describe("AcknowledgedTrim", () => {
	let control: RedisConnection;
	let clock: FakeClock;
	let failures: unknown[];
	const trims: AcknowledgedTrim[] = [];

	beforeAll(async () => {
		control = createConnection({
			url: brokerUrl(),
			name: "acktrim-test",
			random,
		});
		await control.connect();
	});

	afterEach(async () => {
		await Promise.all(trims.splice(0).map((trim) => trim.stop()));
	});

	afterAll(() => control.destroy());

	function uniqueStream(): { topic: Topic; stream: string } {
		const topic = new Topic(`orders.${random.id()}`);
		return { topic, stream: topicStreamKey(topic) };
	}

	function trimOf(
		topic: Topic,
		stream: string,
		withoutGroups: "everything" | "nothing" = "everything",
		connection: RedisConnection = control,
	): AcknowledgedTrim {
		clock = new FakeClock();
		failures = [];
		const trim = new AcknowledgedTrim({
			control: connection,
			topic,
			stream,
			withoutGroups,
			instance: createFlumeInstance({ clock, random }),
			failed: (cause) => failures.push(cause),
		});
		trims.push(trim);
		return trim;
	}

	async function appended(stream: string, count: number): Promise<string[]> {
		const ids: string[] = [];
		for (let index = 0; index < count; index += 1)
			ids.push(await control.xAdd(stream, "*", { envelope: `${index}` }));
		return ids;
	}

	async function groupHolding({
		stream,
		group,
		read,
	}: {
		readonly stream: string;
		readonly group: string;
		readonly read: number;
	}): Promise<string[]> {
		await control.xGroupCreate(stream, group, "0");
		if (read === 0) return [];

		const reply = await control.xReadGroup(
			group,
			"competing",
			{ key: stream, id: ">" },
			{ COUNT: read },
		);
		return (reply ?? []).flatMap(({ messages }) =>
			messages.map(({ id }) => id),
		);
	}

	async function remaining(stream: string): Promise<string[]> {
		const entries = await control.xRange(stream, "-", "+");
		return (entries ?? []).map(({ id }) => id);
	}

	async function trimmed(trim: AcknowledgedTrim): Promise<void> {
		trim.acknowledged();
		await trim.stop();
	}

	it("removes what every group acknowledged, up to the first entry one still has pending", async () => {
		const { topic, stream } = uniqueStream();
		const ids = await appended(stream, 3);
		const [first, second] = await groupHolding({
			stream,
			group: "billing:charge",
			read: 3,
		});
		await control.xAck(stream, "billing:charge", [first, second]);

		await trimmed(trimOf(topic, stream));

		expect(await remaining(stream)).toEqual([ids[2]]);
	});

	it("keeps what one group has yet to read", async () => {
		const { topic, stream } = uniqueStream();
		const ids = await appended(stream, 3);
		const read = await groupHolding({
			stream,
			group: "billing:charge",
			read: 3,
		});
		await control.xAck(stream, "billing:charge", read);
		await groupHolding({ stream, group: "billing:audit", read: 1 });

		await trimmed(trimOf(topic, stream));

		expect(await remaining(stream)).toEqual(ids);
	});

	it("removes every entry of a topic stream no group reads", async () => {
		const { topic, stream } = uniqueStream();
		await appended(stream, 3);

		await trimmed(trimOf(topic, stream, "everything"));

		expect(await remaining(stream)).toEqual([]);
	});

	it("keeps what a group created while it reads has yet to read", async () => {
		const { topic, stream } = uniqueStream();
		await appended(stream, 2);
		let arrived: string[] = [];
		const connection = afterGroupsRead(control, async () => {
			await control.xGroupCreate(stream, "billing:charge", "$");
			arrived = await appended(stream, 2);
		});

		await trimmed(trimOf(topic, stream, "everything", connection));

		expect(await remaining(stream)).toEqual(arrived);
	});

	it("trims to the groups that remain when a group is destroyed while it reads", async () => {
		const { topic, stream } = uniqueStream();
		const ids = await appended(stream, 4);
		const charged = await groupHolding({
			stream,
			group: "billing:charge",
			read: 2,
		});
		await control.xAck(stream, "billing:charge", charged);
		await groupHolding({ stream, group: "billing:audit", read: 1 });
		const connection = afterGroupsRead(control, async () => {
			await control.xGroupDestroy(stream, "billing:audit");
		});

		await trimmed(trimOf(topic, stream, "everything", connection));

		expect({ remaining: await remaining(stream), failures }).toEqual({
			remaining: ids.slice(2),
			failures: [],
		});
	});

	it("leaves a redrive stream no group reads as it is", async () => {
		const { topic, stream } = uniqueStream();
		const ids = await appended(stream, 3);

		await trimmed(trimOf(topic, stream, "nothing"));

		expect(await remaining(stream)).toEqual(ids);
	});

	it("holds the stream's trim key for a second", async () => {
		const { topic, stream } = uniqueStream();
		await appended(stream, 1);
		const trim = trimOf(topic, stream);

		await trimmed(trim);
		const key = acknowledgedTrimKey(topic, stream);

		expect(await control.pTTL(key)).toBeWithin(
			1,
			ACKNOWLEDGED_TRIM_PERIOD_MS + 1,
		);
	});

	it("skips its run while another instance holds the stream's trim key", async () => {
		const { topic, stream } = uniqueStream();
		const ids = await appended(stream, 3);
		await control.set(acknowledgedTrimKey(topic, stream), "another", {
			expiration: { type: "PX", value: 60_000 },
		});

		await trimmed(trimOf(topic, stream));

		expect(await remaining(stream)).toEqual(ids);
	});

	describe("when acknowledgements arrive within a second of its last run", () => {
		it("runs once, at the end of that second", async () => {
			const { topic, stream } = uniqueStream();
			const key = acknowledgedTrimKey(topic, stream);
			const trim = trimOf(topic, stream);
			await appended(stream, 1);
			trim.acknowledged();
			await pollUntil(
				"the first run empties the stream",
				async () => (await remaining(stream)).length === 0,
				5_000,
				systemClock,
			);
			await control.del(key);
			await appended(stream, 2);

			trim.acknowledged();
			trim.acknowledged();
			await claimAndRunReplied(control);
			const ranWithinTheSecond = (await control.exists(key)) === 1;
			const scheduled = clock.pendingTimers;
			clock.advance(ACKNOWLEDGED_TRIM_PERIOD_MS);
			await trim.stop();

			expect({
				ranWithinTheSecond,
				scheduled,
				remaining: await remaining(stream),
			}).toEqual({ ranWithinTheSecond: false, scheduled: 1, remaining: [] });
		});

		it("runs at the end of that second when the clock reads fractions of a millisecond", async () => {
			const { topic, stream } = uniqueStream();
			const trim = trimOf(topic, stream);
			await appended(stream, 1);
			trim.acknowledged();
			await pollUntil(
				"the first run empties the stream",
				async () => (await remaining(stream)).length === 0,
				5_000,
				systemClock,
			);
			await control.del(acknowledgedTrimKey(topic, stream));
			await appended(stream, 1);
			clock.advance(0.5);

			trim.acknowledged();
			clock.advance(ACKNOWLEDGED_TRIM_PERIOD_MS);
			await trim.stop();

			expect(await remaining(stream)).toEqual([]);
		});
	});

	describe("when another instance holds the stream's trim key", () => {
		it("runs again a second later, as that instance's run may have begun before this acknowledgement", async () => {
			const { topic, stream } = uniqueStream();
			await appended(stream, 3);
			const key = acknowledgedTrimKey(topic, stream);
			await control.set(key, "another", {
				expiration: { type: "PX", value: 60_000 },
			});
			const trim = trimOf(topic, stream);
			trim.acknowledged();
			await pollUntil(
				"the run finds the key held",
				() => clock.pendingTimers === 1,
				5_000,
				systemClock,
			);
			await control.del(key);

			clock.advance(ACKNOWLEDGED_TRIM_PERIOD_MS);
			await pollUntil(
				"the second run takes the key",
				async () => (await control.exists(key)) === 1,
				5_000,
				systemClock,
			);
			await trim.stop();

			expect(await remaining(stream)).toEqual([]);
		});
	});

	describe("when stopped while another instance holds the stream's trim key", () => {
		it("leaves no run behind", async () => {
			const { topic, stream } = uniqueStream();
			await appended(stream, 1);
			await control.set(acknowledgedTrimKey(topic, stream), "another", {
				expiration: { type: "PX", value: 60_000 },
			});

			await trimmed(trimOf(topic, stream));

			expect(clock.pendingTimers).toBe(0);
		});
	});

	describe("when a retire has deleted the stream", () => {
		it.each(["everything", "nothing"] as const)(
			"reports no failure when a stream no group reads loses %s",
			async (withoutGroups) => {
				const { topic, stream } = uniqueStream();

				await trimmed(trimOf(topic, stream, withoutGroups));

				expect(failures).toEqual([]);
			},
		);
	});

	describe("when a step of its run fails", () => {
		it("reports the failure", async () => {
			const { topic, stream } = uniqueStream();
			await control.set(stream, "not a stream");
			const trim = trimOf(topic, stream);

			await trimmed(trim);

			expect(failures).toEqual([
				expect.objectContaining({
					message: expect.stringMatching(/^WRONGTYPE /),
				}),
			]);
		});
	});

	describe("when its user may not trim the stream", () => {
		async function connectionDeniedTrim(): Promise<
			AsyncDisposable & { readonly connection: RedisConnection }
		> {
			const name = `flume-${random.id()}`;
			await control.aclSetUser(name, [
				"on",
				`>${name}`,
				"~*",
				"&*",
				"+@all",
				"-xtrim",
			]);
			const url = new URL(brokerUrl());
			url.username = name;
			url.password = name;
			const connection = createConnection({
				url: url.toString(),
				name: "acktrim-denied",
				random,
			});
			await connection.connect();
			return {
				connection,
				[Symbol.asyncDispose]: async () => {
					connection.destroy();
					await control.aclDelUser(name);
				},
			};
		}

		it("reports the refusal once, for permission, and runs no trim again", async () => {
			const { topic, stream } = uniqueStream();
			const key = acknowledgedTrimKey(topic, stream);
			await appended(stream, 1);
			await using denied = await connectionDeniedTrim();
			const trim = trimOf(topic, stream, "everything", denied.connection);
			trim.acknowledged();
			await pollUntil(
				"the trim is refused",
				() => failures.length > 0,
				5_000,
				systemClock,
			);
			await control.del(key);

			trim.acknowledged();
			const scheduled = clock.pendingTimers;
			clock.advance(ACKNOWLEDGED_TRIM_PERIOD_MS);
			trim.acknowledged();
			await trim.stop();

			expect({
				failures,
				scheduled,
				ranAgain: (await control.exists(key)) === 1,
			}).toEqual({
				failures: [
					expect.objectContaining({
						constructor: SweepRefusedError,
						reason: "permission",
						cause: expect.objectContaining({
							message: expect.stringMatching(/^NOPERM /),
						}),
					}),
				],
				scheduled: 0,
				ranAgain: false,
			});
		});

		it("runs no trim that waited behind the refused one", async () => {
			const { topic, stream } = uniqueStream();
			await appended(stream, 1);
			await using denied = await connectionDeniedTrim();
			const held = heldAtGroupsRead(denied.connection);
			const trim = trimOf(topic, stream, "everything", held.connection);
			trim.acknowledged();
			await held.reached;
			trim.acknowledged();
			clock.advance(ACKNOWLEDGED_TRIM_PERIOD_MS);
			await control.del(acknowledgedTrimKey(topic, stream));

			held.release();
			await trim.stop();

			expect(failures).toEqual([
				expect.objectContaining({ constructor: SweepRefusedError }),
			]);
		});
	});
});

/** Holds the connection's first read of a stream's groups until `release`, and resolves `reached` once that read is held. */
function heldAtGroupsRead(connection: RedisConnection): {
	readonly connection: RedisConnection;
	readonly reached: Promise<void>;
	readonly release: () => void;
} {
	const reached = Promise.withResolvers<void>();
	const released = Promise.withResolvers<void>();
	let held = false;
	return {
		reached: reached.promise,
		release: () => released.resolve(),
		connection: intercepting(
			connection,
			"xInfoGroups",
			async (original, ...args) => {
				if (!held) {
					held = true;
					reached.resolve();
					await released.promise;
				}
				return original(...args);
			},
		),
	};
}

/** Runs `between` once, after the connection's first read of a stream's groups returns. */
function afterGroupsRead(
	connection: RedisConnection,
	between: () => Promise<void>,
): RedisConnection {
	let ran = false;
	return intercepting(connection, "xInfoGroups", async (original, ...args) => {
		const reply = await original(...args);
		if (!ran) {
			ran = true;
			await between();
		}
		return reply;
	});
}

/**
 * Waits for two round trips on the connection a trim shares with the test.
 * The server answers one connection in order, so the first reply lands
 * behind the trim's claim of its key and the second behind the command the
 * claim's reply sends next.
 */
async function claimAndRunReplied(connection: {
	ping(): Promise<unknown>;
}): Promise<void> {
	await connection.ping();
	await connection.ping();
}
