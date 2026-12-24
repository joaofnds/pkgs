import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import { EventEmitter2 } from "@nestjs/event-emitter";
import { FakeApp } from "./fake-app";
import { StreamDriver } from "./stream-driver";

describe("dead letters", () => {
	const rejectEvent = () => Promise.reject(new Error("oops"));

	let app: FakeApp;
	let stream: StreamDriver;
	let otherStream: StreamDriver;
	let deadEvent: string;
	let handled: unknown[];

	beforeEach(async () => {
		const name = randomUUID();
		const otherName = `${name}-other`;
		deadEvent = `dead:${name}`;
		app = new FakeApp({
			name,
			send: `${name}-sent`,
			receive: name,
			eventEmitter: new EventEmitter2(),
		});
		app.options.receiveEvents.push({
			name: otherName,
			deserialize: () => {
				throw new Error("oops");
			},
		});
		app.options.reclaim.maxDeliveries = 1;
		handled = [];
		app.handle = (args) => {
			handled.push(args);

			return rejectEvent();
		};
		stream = new StreamDriver({ stream: name, ...app.options.stream });
		otherStream = new StreamDriver({
			stream: otherName,
			...app.options.stream,
		});
		await Promise.all([app.start(), stream.connect(), otherStream.connect()]);
	});

	afterEach(async () => {
		await Promise.all([
			app.stop(),
			stream.disconnect(),
			otherStream.disconnect(),
		]);
	});

	it("keeps the event under its own id", async () => {
		const id = await stream.add({ payload: "A" });
		await app.eventEmitter.waitFor(deadEvent);
		await stream.untilAcknowledged(id);

		expect(await stream.deadLetters()).toEqual([
			{ id, fields: { payload: "A", messageID: id } },
		]);
	});

	it("announces the event in the app that gave up on it", async () => {
		const id = await stream.add({ payload: "A" });
		const announced = await app.eventEmitter.waitFor(deadEvent);

		expect(announced).toEqual([
			{ stream: app.receive, messageID: id, message: "A" },
		]);
	});

	it("retries the event until its delivery count reaches maxDeliveries", async () => {
		app.options.reclaim.maxDeliveries = 3;

		await stream.add({ payload: "A" });
		await app.eventEmitter.waitFor(deadEvent);

		expect(handled).toEqual(["A", "A"]);
	});

	it("gives up on the oldest event before it retries a later one", async () => {
		app.options.reclaim.count = 1;
		app.options.reclaim.maxDeliveries = 3;
		app.options.reclaim.minIdleTime = 0;

		await stream.add({ payload: "A" });
		await stream.add({ payload: "B" });
		await app.eventEmitter.waitFor(deadEvent);

		expect(handled.filter((args) => args === "B")).toEqual(["B"]);
	});

	it("keeps an event another producer wrote without a payload", async () => {
		const id = await stream.add({ data: "A" });
		await app.eventEmitter.waitFor(deadEvent);
		await stream.untilAcknowledged(id);

		expect(await stream.deadLetters()).toEqual([
			{ id, fields: { data: "A", messageID: id } },
		]);
	});

	describe("in one reclaim", () => {
		let announced: string[];

		beforeEach(() => {
			announced = [];
			app.options.reclaim.count = 1;
			app.options.reclaim.minIdleTime = 0;
			app.pauseReclaim();
			app.eventEmitter.on(deadEvent, ({ message }) => {
				announced.push(message);
				app.pauseReclaim();
			});
		});

		it("gives up on no more than count events", async () => {
			await stream.add({ payload: "A" });
			await stream.untilDelivered(await stream.add({ payload: "B" }), 1);

			app.resumeReclaim();
			await app.eventEmitter.waitFor(deadEvent);
			await stream.untilDelivered(await stream.add({ payload: "C" }), 1);

			expect(announced).toEqual(["A"]);
		});

		it("tries an event Redis refuses to store once", async () => {
			await stream.refuseDeadLetters();
			const refused = await stream.add({ payload: "A" });
			await stream.untilDelivered(refused, 1);

			app.resumeReclaim();
			await stream.untilDelivered(refused, 2);
			app.pauseReclaim();
			const deliveries = await stream.deliveries(refused);
			await stream.untilDelivered(await stream.add({ payload: "B" }), 1);

			expect(await stream.deliveries(refused)).toBe(deliveries);
		});

		it("stops storing at the first event Redis refuses", async () => {
			app.handle = () => new Promise(() => {});
			await stream.refuseDeadLetters();
			const first = await stream.add({ payload: "A" });
			const second = await stream.add({ payload: "B" });
			const last = await stream.add({ payload: "C" });
			await stream.untilDelivered(last, 1);
			app.options.reclaim.minIdleTime = 60_000;
			await stream.leaveIdle([first, second, last], 60_000);

			app.resumeReclaim();
			await stream.untilDelivered(last, 2);

			expect(app.logger.errors).toEqual([
				`failed to move ${first} of ${app.receive} to ${deadEvent}`,
			]);
		});

		it("skips an event that another consumer finished meanwhile", async () => {
			app.options.reclaim.count = 5;
			await stream.add({ payload: "A" });
			await stream.add({ payload: "B" });
			await stream.add({ payload: "C" });
			const finished = await stream.add({ payload: "D" });
			const last = await stream.add({ payload: "E" });
			await stream.untilDelivered(last, 1);
			app.eventEmitter.once(deadEvent, () => stream.acknowledge(finished));

			app.resumeReclaim();
			await stream.untilAcknowledged(last);

			expect(announced).toEqual(["A", "B", "C", "E"]);
			expect(handled).toEqual(["A", "B", "C", "D", "E"]);
		});

		it.each([
			["hangs", () => new Promise(() => {})],
			["fails", rejectEvent],
		])("goes on when a listener of dead letters %s", async (_, listener) => {
			app.options.reclaim.count = 2;
			app.eventEmitter.on(deadEvent, listener);
			await stream.add({ payload: "A" });
			const last = await stream.add({ payload: "B" });
			await stream.untilDelivered(last, 1);

			app.resumeReclaim();
			await stream.untilAcknowledged(last);

			expect(announced).toEqual(["A", "B"]);
		});

		it("does not pile up while Redis is slow", async () => {
			await stream.add({ payload: "A" });
			await stream.untilDelivered(await stream.add({ payload: "B" }), 1);

			await stream.stall(4 * app.options.reclaim.interval);
			app.resumeReclaim();
			await app.eventEmitter.waitFor(deadEvent);
			await stream.untilDelivered(await stream.add({ payload: "C" }), 1);

			expect(announced).toEqual(["A"]);
		});

		it("goes on with the other streams when one fails", async () => {
			const id = await otherStream.add({ payload: "A" });
			await otherStream.untilDelivered(id, 1);
			await stream.replaceStream();

			app.resumeReclaim();
			await otherStream.untilAcknowledged(id);

			expect(await otherStream.deadLetters()).toEqual([
				{ id, fields: { payload: "A", messageID: id } },
			]);
			expect(app.logger.errors).toContain(
				`failed to reclaim events of ${app.receive}`,
			);
		});

		describe("when many events that are not idle wait between idle ones", () => {
			let second: string;
			let third: string;

			beforeEach(async () => {
				const first = await stream.add({ payload: "A" });
				for (let sent = 0; sent < 40; sent++) {
					await stream.add({ payload: "busy" });
				}
				second = await stream.add({ payload: "B" });
				third = await stream.add({ payload: "C" });
				await stream.untilDelivered(third, 1);

				app.options.reclaim.minIdleTime = 60_000;
				await stream.leaveIdle([first, second, third], 60_000);
			});

			it("reaches the idle ones", async () => {
				app.options.reclaim.count = 3;

				app.resumeReclaim();
				await stream.untilAcknowledged(third);

				expect(announced).toEqual(["A", "B", "C"]);
			});

			it("gives up on no more than count events", async () => {
				app.options.reclaim.count = 2;

				app.resumeReclaim();
				await stream.untilAcknowledged(second);
				await stream.untilDelivered(await stream.add({ payload: "D" }), 1);

				expect(announced).toEqual(["A", "B"]);
			});
		});
	});

	describe("when the reclaim of one stream takes long", () => {
		let lastRefused: string;

		beforeEach(async () => {
			await app.stop();
			await stream.refuseDeadLetters();
			lastRefused = await stream.addDelivered(1000);

			app.options.reclaim.interval = 10;
			app.options.reclaim.count = 1;
			app.options.reclaim.minIdleTime = 0;
			app.pauseReclaim();
			await app.start();
		});

		it("goes on with the other streams", async () => {
			await otherStream.add({ payload: "B" });
			const last = await otherStream.add({ payload: "C" });
			await otherStream.untilDelivered(last, 1);

			app.resumeReclaim();
			await otherStream.untilAcknowledged(last);

			expect(await stream.deliveries(lastRefused)).toBe(1);
		});
	});

	describe("when a later event was dead-lettered first", () => {
		it("keeps the event right after it", async () => {
			await stream.addDeadLetter("7-0", { payload: "B", messageID: "7-0" });

			await stream.add({ payload: "A" }, { id: "5-0" });
			await app.eventEmitter.waitFor(deadEvent);
			await stream.untilAcknowledged("5-0");

			expect(await stream.deadLetters()).toEqual([
				{ id: "7-0", fields: { payload: "B", messageID: "7-0" } },
				{ id: "7-1", fields: { payload: "A", messageID: "5-0" } },
			]);
		});
	});

	describe("when another event took the id", () => {
		it("keeps both events", async () => {
			await stream.addDeadLetter("5-1", { payload: "B", messageID: "4-0" });

			await stream.add({ payload: "A" }, { id: "5-1" });
			await app.eventEmitter.waitFor(deadEvent);
			await stream.untilAcknowledged("5-1");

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

			await stream.add({ payload: "A" }, { id: "5-0" });
			await app.eventEmitter.waitFor(deadEvent);
			await stream.untilAcknowledged("5-0");

			expect(await stream.deadLetters()).toEqual([{ id: "5-0", fields }]);
		});
	});

	describe("when the dead letters outgrow deadMaxLen", () => {
		it("drops the oldest", async () => {
			const oldest = Array.from({ length: 200 }, (_, i) => `1-${i + 1}`);
			await Promise.all(
				oldest.map((id) => stream.addDeadLetter(id, { payload: "old" })),
			);

			const id = await stream.add({ payload: "A" });
			await app.eventEmitter.waitFor(deadEvent);
			await stream.untilAcknowledged(id);

			const kept = (await stream.deadLetters())?.map((entry) => entry.id);
			expect(kept).not.toContain("1-1");
			expect(kept).toContain(id);
		});
	});

	describe("when Redis refuses to store the event", () => {
		beforeEach(() => stream.refuseDeadLetters());

		it("announces the event only once Redis accepts it", async () => {
			const announced: string[] = [];
			app.eventEmitter.on(deadEvent, ({ message }) => announced.push(message));
			const id = await stream.add({ payload: "A" });
			await stream.untilDelivered(id, 3);

			await stream.acceptDeadLetters();
			await app.eventEmitter.waitFor(deadEvent);

			expect(announced).toEqual(["A"]);
		});

		it("keeps the event once Redis accepts it", async () => {
			const id = await stream.add({ payload: "A" });
			await stream.untilDelivered(id, 3);

			await stream.acceptDeadLetters();
			await stream.untilAcknowledged(id);

			expect(await stream.deadLetters()).toEqual([
				{ id, fields: { payload: "A", messageID: id } },
			]);
		});

		describe("and later events wait behind it", () => {
			beforeEach(async () => {
				app.options.reclaim.maxDeliveries = 5;
				app.options.reclaim.minIdleTime = 0;

				for (const payload of ["A1", "A2"]) {
					await stream.untilDelivered(await stream.add({ payload }), 6);
				}
			});

			it.each([1, 10])("retries them, claiming %i at a time", async (count) => {
				app.options.reclaim.count = count;

				await stream.add({ payload: "B" });
				await app.recoverFromFailure();

				expect(app.received).toContainEqual({ event: app.receive, args: "B" });
			});
		});
	});
});
