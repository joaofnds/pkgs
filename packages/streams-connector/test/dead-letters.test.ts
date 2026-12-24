import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { FaultProxy } from "@joaofnds/flume-test-support";
import { ErrorReply, RESP_TYPES, RedisClientOptions } from "redis";
import { FakeApp } from "./fake-app";
import { StreamDriver } from "./stream-driver";

describe("dead letters", () => {
	const redisUrl =
		process.env.WORKSPACE_TEST_BROKER_URLS ?? "redis://localhost:6379";

	let proxy: FaultProxy;
	let app: FakeApp;
	let stream: StreamDriver;
	let otherStream: StreamDriver;
	let deadEvent: string;

	beforeEach(async () => {
		proxy = await FaultProxy.start(redisUrl);
		app = FakeApp.withOwnStreams();
		app.options.redis.url = proxy.url;
		const otherName = `${app.receive}-other`;
		app.options.receiveEvents.push({
			name: otherName,
			deserialize: () => {
				throw new Error("oops");
			},
		});
		app.options.reclaim.maxDeliveries = 1;
		app.failHandlers();
		deadEvent = `dead:${app.receive}`;
		stream = new StreamDriver({ stream: app.receive, ...app.options.stream });
		otherStream = new StreamDriver({
			stream: otherName,
			...app.options.stream,
		});
		await Promise.all([app.start(), stream.connect(), otherStream.connect()]);
	});

	afterEach(async () => {
		await Promise.all([
			app.stopNow(),
			stream.disconnect(),
			otherStream.disconnect(),
		]);
		proxy.close();
	});

	it("keeps the event under its own id", async () => {
		const id = await stream.addDelivered({ payload: "A" });

		await app.reclaim();

		expect(await stream.deadLetters()).toEqual([
			{ id, fields: { payload: "A", messageID: id } },
		]);
	});

	it("acknowledges the event", async () => {
		const id = await stream.addDelivered({ payload: "A" });

		await app.reclaim();

		expect(await stream.isPending(id)).toBe(false);
	});

	it("announces the event in the app that gave up on it", async () => {
		const id = await stream.addDelivered({ payload: "A" });
		const announcement = app.eventEmitter.waitFor(deadEvent);

		await app.reclaim();

		expect(await announcement).toEqual([
			{ stream: app.receive, messageID: id, message: "A" },
		]);
	});

	it("retries the event until its delivery count reaches maxDeliveries", async () => {
		app.options.reclaim.maxDeliveries = 3;
		await stream.addDelivered({ payload: "A" });

		await app.reclaim();
		await app.reclaim();

		expect(app.attempted).toEqual(["A", "A"]);
		expect(await stream.deadPayloads()).toEqual(["A"]);
	});

	it("gives up on the oldest event before it retries a later one", async () => {
		app.options.reclaim.count = 1;
		app.options.reclaim.maxDeliveries = 3;
		await stream.addDelivered({ payload: "A" });
		await stream.addDelivered({ payload: "B" });

		await app.reclaim();
		await app.reclaim();

		expect(app.attempted).toEqual(["A", "B", "A"]);
		expect(await stream.deadPayloads()).toEqual(["A"]);
	});

	it("gives up on no more than count events in one reclaim", async () => {
		app.options.reclaim.count = 1;
		await stream.addDelivered({ payload: "A" });
		await stream.addDelivered({ payload: "B" });

		await app.reclaim();

		expect(await stream.deadPayloads()).toEqual(["A"]);
	});

	it("retries no more than count events in one reclaim", async () => {
		app.options.reclaim.count = 1;
		app.options.reclaim.maxDeliveries = 3;
		await stream.addDelivered({ payload: "A" });
		await stream.addDelivered({ payload: "B" });

		await app.reclaim();

		expect(app.attempted).toEqual(["A", "B", "A"]);
	});

	it("keeps an event another producer wrote without a payload", async () => {
		const id = await stream.addDelivered({ data: "A" });

		await app.reclaim();

		expect(await stream.deadLetters()).toEqual([
			{ id, fields: { data: "A", messageID: id } },
		]);
	});

	it("claims no event that is not idle", async () => {
		app.options.reclaim.minIdleTime = 60_000;
		await stream.addDelivered({ payload: "A" });
		proxy.stallOn("XCLAIM");

		expect(await app.reclaim()).toBeUndefined();
	});

	describe("while an event is being stored", () => {
		it("leaves the next one to the other instances", async () => {
			await stream.addDelivered({ payload: "A" });
			const next = await stream.addDelivered({ payload: "B" });
			const storing = proxy.stallOn("XADD");
			await app.startReclaim();

			await storing;

			expect(await stream.deliveries(next)).toBe(1);
		});
	});

	describe("while an event is being claimed", () => {
		let claimed: string;

		beforeEach(async () => {
			app.options.reclaim.minIdleTime = 60_000;
			claimed = await stream.addDelivered({ payload: "A" });
			const next = await stream.addDelivered({ payload: "B" });
			await stream.leaveIdle([claimed, next], 60_000);
			const claiming = proxy.stallOn("XCLAIM");
			await app.startReclaim();
			await claiming;
		});

		it("goes on with the next one when another instance claims it", async () => {
			await stream.claimElsewhere(claimed);

			proxy.resume();
			await app.untilReclaimed();

			expect(await stream.deadPayloads()).toEqual(["B"]);
		});

		it("goes on with the next one when it is acknowledged", async () => {
			await stream.acknowledge(claimed);

			proxy.resume();
			await app.untilReclaimed();

			expect(await stream.deadPayloads()).toEqual(["B"]);
		});
	});

	describe("when another instance retried a later event while one was stored", () => {
		it("gives up on the later one at maxDeliveries", async () => {
			app.options.reclaim.maxDeliveries = 3;
			app.options.reclaim.minIdleTime = 60_000;
			const first = await stream.addDelivered({ payload: "A" });
			const later = await stream.addDelivered({ payload: "B" });
			await stream.abandon(first, { deliveries: 2, idle: 60_000 });
			await stream.abandon(later, { deliveries: 1, idle: 60_000 });
			const storing = proxy.stallOn("XADD");
			await app.startReclaim();
			await storing;
			await stream.abandon(later, { deliveries: 2, idle: 60_000 });

			proxy.resume();
			await app.untilReclaimed();

			expect(await stream.deadPayloads()).toEqual(["A", "B"]);
		});
	});

	describe.each([
		["hangs", () => new Promise(() => {})],
		["fails", () => Promise.reject(new Error("oops"))],
	])("when a listener of dead letters %s", (_, listener) => {
		it("goes on with the next event", async () => {
			app.eventEmitter.on(deadEvent, listener);
			await stream.addDelivered({ payload: "A" });
			await stream.addDelivered({ payload: "B" });

			await app.reclaim();

			expect(await stream.deadPayloads()).toEqual(["A", "B"]);
		});
	});

	describe("when the reclaim of one stream fails", () => {
		beforeEach(async () => {
			await otherStream.addDelivered({ payload: "A" });
			await stream.replaceStream();

			await app.reclaim();
		});

		it("goes on with the other streams", async () => {
			expect(await otherStream.deadPayloads()).toEqual(["A"]);
		});

		it("logs the stream that failed", () => {
			expect(app.logger.errors).toContain(
				`failed to reclaim events of ${app.receive}`,
			);
		});
	});

	describe("when the app asks Redis for numbers as text", () => {
		let mapped: FakeApp;
		let mappedStream: StreamDriver;

		beforeEach(async () => {
			const commandOptions: RedisClientOptions["commandOptions"] = {
				typeMapping: { [RESP_TYPES.NUMBER]: String },
			};
			mapped = FakeApp.withOwnStreams();
			mapped.options.redis.commandOptions = commandOptions;
			mapped.options.reclaim.maxDeliveries = 3;
			mapped.failHandlers();
			mappedStream = new StreamDriver({
				stream: mapped.receive,
				...mapped.options.stream,
			});
			await Promise.all([mapped.start(), mappedStream.connect()]);
		});

		afterEach(() => Promise.all([mapped.stopNow(), mappedStream.disconnect()]));

		it("retries the event until its delivery count reaches maxDeliveries", async () => {
			await mappedStream.addDelivered({ payload: "A" });

			await mapped.reclaim();
			await mapped.reclaim();

			expect(mapped.attempted).toEqual(["A", "A"]);
		});
	});

	describe("when many events that are not idle wait between idle ones", () => {
		beforeEach(async () => {
			app.options.reclaim.minIdleTime = 60_000;
			const first = await stream.add({ payload: "A" });
			await stream.addMany(40, { payload: "busy" });
			const second = await stream.add({ payload: "B" });
			const third = await stream.addDelivered({ payload: "C" });
			await stream.leaveIdle([first, second, third], 60_000);
		});

		it("reaches the idle ones", async () => {
			app.options.reclaim.count = 3;

			await app.reclaim();

			expect(await stream.deadPayloads()).toEqual(["A", "B", "C"]);
		});

		it("gives up on no more than count events", async () => {
			app.options.reclaim.count = 2;

			await app.reclaim();

			expect(await stream.deadPayloads()).toEqual(["A", "B"]);
		});
	});

	describe("when a later event was dead-lettered first", () => {
		it("keeps the event right after it", async () => {
			await stream.addDeadLetter("7-0", { payload: "B", messageID: "7-0" });
			await stream.addDelivered({ payload: "A" }, { id: "5-0" });

			await app.reclaim();

			expect(await stream.deadLetters()).toEqual([
				{ id: "7-0", fields: { payload: "B", messageID: "7-0" } },
				{ id: "7-1", fields: { payload: "A", messageID: "5-0" } },
			]);
		});
	});

	describe("when the event was already kept under a higher id", () => {
		it("keeps that copy alone", async () => {
			await stream.addDeadLetter("7-0", { payload: "B", messageID: "7-0" });
			await stream.addDeadLetter("7-1", { payload: "A", messageID: "5-0" });
			await stream.addDelivered({ payload: "A" }, { id: "5-0" });

			await app.reclaim();

			expect(await stream.deadPayloads()).toEqual(["B", "A"]);
		});
	});

	describe("when many dead letters precede the copy", () => {
		it("keeps that copy alone", async () => {
			await stream.addDeadLetters(150);
			await stream.addDeadLetter("2-0", { payload: "A", messageID: "1-0" });
			const kept = await stream.deadLetters();
			await stream.addDelivered({ payload: "A" }, { id: "1-0" });

			await app.reclaim();

			expect(await stream.deadLetters()).toEqual(kept);
		});
	});

	describe("when another event took the id", () => {
		it("keeps both events", async () => {
			await stream.addDeadLetter("5-1", { payload: "B", messageID: "4-0" });
			await stream.addDelivered({ payload: "A" }, { id: "5-1" });

			await app.reclaim();

			expect(await stream.deadLetters()).toEqual([
				{ id: "5-1", fields: { payload: "B", messageID: "4-0" } },
				{ id: "5-2", fields: { payload: "A", messageID: "5-1" } },
			]);
		});
	});

	describe("when the event was already kept", () => {
		it.each([
			["this version", { payload: "A", messageID: "5-0" }],
			["a version that wrote no messageID", { payload: "A" }],
		])("keeps the copy of %s alone", async (_, fields) => {
			await stream.addDeadLetter("5-0", fields);
			await stream.addDelivered({ payload: "A" }, { id: "5-0" });

			await app.reclaim();

			expect(await stream.deadLetters()).toEqual([{ id: "5-0", fields }]);
		});
	});

	describe("when the dead letters outgrow deadMaxLen", () => {
		it("drops the oldest", async () => {
			await stream.addDeadLetters(200);
			await stream.addDelivered({ payload: "A" });

			await app.reclaim();

			const kept = await stream.deadPayloads();
			expect(kept).not.toContain("old 1");
			expect(kept).toContain("A");
		});
	});

	describe("when Redis refuses to store an event", () => {
		let refused: string;

		beforeEach(async () => {
			await stream.refuseDeadLetters();
			refused = await stream.addDelivered({ payload: "A" });
		});

		it("tries the event once in a reclaim", async () => {
			await app.reclaim();

			expect(await stream.deliveries(refused)).toBe(2);
		});

		it("logs the reason that Redis gave", async () => {
			await app.reclaim();

			expect(app.logger.causes).toContainEqual(
				new ErrorReply(
					"ERR The stream has exhausted the last possible ID, unable to add more items",
				),
			);
		});

		it("does not announce the event", async () => {
			const announced: unknown[] = [];
			app.eventEmitter.on(deadEvent, (event) => announced.push(event));

			await app.reclaim();

			expect(announced).toEqual([]);
		});

		it("keeps the event once Redis accepts it", async () => {
			await app.reclaim();
			await stream.acceptDeadLetters();

			await app.reclaim();

			expect(await stream.deadPayloads()).toEqual(["A"]);
		});

		describe("and later events have reached maxDeliveries too", () => {
			it("leaves the later ones to the other instances", async () => {
				const later = await stream.addDelivered({ payload: "B" });

				await app.reclaim();

				expect(await stream.deliveries(later)).toBe(1);
			});

			it("logs only the first refusal", async () => {
				await stream.addDelivered({ payload: "B" });

				await app.reclaim();

				expect(app.logger.failuresToMove).toEqual([
					`failed to move ${refused} of ${app.receive} to ${deadEvent}`,
				]);
			});

			it.each([1, 10])(
				"retries the events behind them, taking %i at a time",
				async (count) => {
					await stream.addDelivered({ payload: "B" });
					app.options.reclaim.maxDeliveries = 3;
					await app.reclaim();
					await stream.addDelivered({ payload: "C" });
					app.options.reclaim.count = count;

					await app.reclaim();

					expect(app.attempted).toEqual(["A", "B", "A", "B", "C", "C"]);
				},
			);
		});
	});
});
