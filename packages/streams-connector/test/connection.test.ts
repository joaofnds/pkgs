import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { ChildProcess, fork } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { join } from "node:path";
import { FaultProxy, rejectionOf } from "@joaofnds/flume-test-support";
import { EventEmitter2 } from "@nestjs/event-emitter";
import { ErrorReply } from "redis";
import { FakeApp } from "./fake-app";
import { StreamDriver } from "./stream-driver";

describe("connection to Redis", () => {
	const redisUrl =
		process.env.WORKSPACE_TEST_BROKER_URLS ?? "redis://localhost:6379";

	let proxy: FaultProxy;
	let app: FakeApp;
	let received: StreamDriver;
	let sent: StreamDriver;

	beforeEach(async () => {
		proxy = await FaultProxy.start(redisUrl);

		const name = randomUUID();
		app = new FakeApp({
			name,
			send: `${name}-sent`,
			receive: name,
			eventEmitter: new EventEmitter2(),
		});
		app.options.redis.url = proxy.url;
		received = new StreamDriver({
			stream: app.receive,
			...app.options.stream,
		});
		sent = new StreamDriver({ stream: app.send, ...app.options.stream });
		await Promise.all([app.start(), received.connect(), sent.connect()]);
	});

	afterEach(async () => {
		await Promise.all([app.stop(), received.disconnect(), sent.disconnect()]);
		proxy.close();
	});

	describe("when Redis is away", () => {
		beforeEach(async () => {
			const disconnected = app.untilDisconnected();
			proxy.close();
			await disconnected;
		});

		it("stops at once", async () => {
			const start = performance.now();

			await app.stop();

			expect(performance.now() - start).toBeLessThan(500);
		});

		it("does not start", async () => {
			await app.stop();

			expect(await rejectionOf(app.start())).toBeInstanceOf(Error);
		});
	});

	describe("when Redis never answers the app that stops", () => {
		it("stops", async () => {
			proxy.dropRepliesAfter("QUIT");

			expect(await app.stop()).toBeUndefined();
		});
	});

	describe("when Redis is slow while the app stops", () => {
		it("sends the event it was sending", async () => {
			await sent.stall(300);

			const emitted = app.emit("A");
			await app.stop();
			await emitted;

			expect(await sent.payloads()).toEqual(["A"]);
		});
	});

	describe("when the app stops", () => {
		it("logs no error", async () => {
			await app.stop();

			expect(app.logger.errors).toEqual([]);
		});

		it("logs no error for the reclaim it cuts short", async () => {
			app.pauseReclaim();
			app.handle = () => new Promise(() => {});
			const unfinished = await received.add({ payload: "A" });
			await received.untilDelivered(unfinished, 1);
			await received.leaveIdle([unfinished], app.options.reclaim.minIdleTime);
			const reclaiming = proxy.stallOn("XAUTOCLAIM");
			app.resumeReclaim();
			await reclaiming;

			const stopped = app.stop();
			proxy.resume();
			await stopped;

			expect(app.logger.errors).toEqual([]);
		});
	});

	describe("when reconnectStrategy gives up", () => {
		let child: ChildProcess;

		afterEach(() => child.kill());

		it.each([0, 1])(
			"ends the process after %d more attempts",
			async (attempts) => {
				child = fork(
					join(__dirname, "app-that-gives-up.ts"),
					[proxy.url, String(attempts)],
					{ stdio: ["ignore", "ignore", "ignore", "ipc"] },
				);
				await once(child, "message");
				const exit = once(child, "exit");

				proxy.close();

				expect(await exit).toEqual([1, null]);
			},
		);
	});

	describe("when Redis is back", () => {
		beforeEach(async () => {
			const disconnected = app.untilDisconnected();
			proxy.refuseNew();
			proxy.sever();
			await disconnected;
		});

		it("receives the events stored meanwhile", async () => {
			const arrival = app.eventEmitter.waitFor(app.receive);
			await received.add({ payload: "A" });
			proxy.acceptNew();

			expect(await arrival).toEqual(["A"]);
		});

		it("sends later events", async () => {
			proxy.acceptNew();

			await app.emit("A");

			expect(await sent.payloads()).toEqual(["A"]);
		});
	});

	describe("when Redis refuses an event the app sends", () => {
		beforeEach(() => sent.replaceStream());

		it("rejects an emitAsync", async () => {
			expect(await rejectionOf(app.emit("A"))).toBeInstanceOf(ErrorReply);
		});

		it("logs the failure of an emit", async () => {
			app.eventEmitter.emit(app.send, "A");
			await app.logger.untilError();

			expect(app.logger.errors).toEqual([`failed to send ${app.send}`]);
		});
	});

	describe("when Redis refuses a read", () => {
		it("waits before it reads again", async () => {
			app.pauseReclaim();
			await received.replaceStream();
			await app.logger.untilError();
			const start = performance.now();

			await app.logger.untilError();

			expect(performance.now() - start).toBeGreaterThan(500);
		});
	});

	describe("when the connection ends before a dead letter is acknowledged", () => {
		it("announces the dead letter", async () => {
			app.options.reclaim.maxDeliveries = 1;
			app.handle = () => Promise.reject(new Error("oops"));
			const announcement = app.eventEmitter.waitFor(`dead:${app.receive}`);
			const acknowledged = proxy.dropRepliesAfter("XACK");

			const id = await received.add({ payload: "A" });
			await acknowledged;
			proxy.sever();

			expect(await announcement).toEqual([
				{ stream: app.receive, messageID: id, message: "A" },
			]);
		});
	});

	describe("when Redis lost its data", () => {
		beforeEach(async () => {
			const arrival = app.eventEmitter.waitFor(app.receive);
			await received.add({ payload: "old" });
			await arrival;
		});

		it("receives the events sent before the group exists again", async () => {
			const arrivals: unknown[] = [];
			app.eventEmitter.on(app.receive, (args) => arrivals.push(args));
			const last = app.eventEmitter.waitFor(
				app.receive,
				(args: unknown) => args === "B",
			);
			await received.removeStream();

			await received.add({ payload: "A" });
			await received.add({ payload: "B" });
			await last;

			expect(arrivals).toEqual(["A", "B"]);
		});
	});

	describe("when Redis lost the consumer group", () => {
		it("receives later events", async () => {
			await received.removeGroup();
			await received.untilGroupExists();

			const arrival = app.eventEmitter.waitFor(app.receive);
			await received.add({ payload: "A" });

			expect(await arrival).toEqual(["A"]);
		});
	});
});
