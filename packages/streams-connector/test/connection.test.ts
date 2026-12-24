import { afterEach, beforeEach, describe, expect, it, jest } from "bun:test";
import { ChildProcess, fork } from "node:child_process";
import { once } from "node:events";
import { join } from "node:path";
import { FaultProxy, rejectionOf } from "@joaofnds/flume-test-support";
import { DisconnectsClientError, ErrorReply, TimeoutReadError } from "redis";
import { FakeApp } from "./fake-app";
import { stopOnLastRead } from "./stop-on-last-read";
import { StreamDriver } from "./stream-driver";
import { until } from "./until";

describe("connection to Redis", () => {
	const redisUrl =
		process.env.WORKSPACE_TEST_BROKER_URLS ?? "redis://localhost:6379";

	let proxy: FaultProxy;
	let app: FakeApp;
	let received: StreamDriver;
	let sent: StreamDriver;

	beforeEach(async () => {
		proxy = await FaultProxy.start(redisUrl);
		app = FakeApp.withOwnStreams();
		app.options.redis.url = proxy.url;
		received = new StreamDriver({
			stream: app.receive,
			...app.options.stream,
		});
		sent = new StreamDriver({ stream: app.send, ...app.options.stream });
		await Promise.all([app.start(), received.connect(), sent.connect()]);
	});

	afterEach(async () => {
		await Promise.all([
			app.stopNow(),
			received.disconnect(),
			sent.disconnect(),
		]);
		proxy.close();
	});

	describe("when Redis is away", () => {
		beforeEach(async () => {
			const disconnected = app.untilDisconnected();
			proxy.close();
			await disconnected;
		});

		it("stops without waiting for Redis to take an event", async () => {
			const rejection = rejectionOf(app.emit("A"));

			await app.stop();

			expect(await rejection).toBeInstanceOf(DisconnectsClientError);
		});

		it("does not start", async () => {
			await app.stop();

			expect(await rejectionOf(app.start())).toBeInstanceOf(Error);
		});
	});

	describe("when Redis accepts new connections without answering them", () => {
		beforeEach(() => proxy.holdNew());

		describe("and the app starts", () => {
			let late: FakeApp;

			beforeEach(() => {
				late = FakeApp.withOwnStreams();
				late.options.redis.url = proxy.url;
			});

			it("does not start", async () => {
				const rejection = rejectionOf(late.start());

				await late.expireHandshakes();

				expect(await rejection).toBeInstanceOf(Error);
			});

			it("leaves no connection open", async () => {
				const rejection = rejectionOf(late.start());

				await late.expireHandshakes();
				await rejection;

				expect(await until(() => proxy.connectionsHeld === 0)).toBeUndefined();
			});
		});

		describe("and the app lost its connections", () => {
			beforeEach(async () => {
				proxy.sever();
				await until(() => proxy.connectionsHeld === app.CLIENT_COUNT);
			});

			it("sends later events once Redis answers", async () => {
				proxy.acceptNew();

				await app.expireHandshakes();
				await sent.untilConnections(app.name, app.CLIENT_COUNT);

				expect(await app.emit("A")).toBeUndefined();
			});

			it("leaves no timer that holds the process open when it stops", async () => {
				await app.stop();

				expect(app.timers.running).toEqual([]);
			});

			it("waits no longer for a connection that ends", async () => {
				proxy.close();
				await app.logger.untilLogged(
					"the connection to Redis failed",
					2 * app.CLIENT_COUNT,
				);

				await app.stop();

				expect(app.timers.running).toEqual([]);
			});
		});
	});

	describe("when Redis never answers the app that stops", () => {
		it("stops", async () => {
			proxy.stall();

			expect(await app.stopNow()).toBeUndefined();
		});

		it("leaves no connection open", async () => {
			proxy.stall();

			await app.stopNow();

			expect(await received.untilDisconnected(app.name)).toBeUndefined();
		});
	});

	describe("when Redis is slow while the app stops", () => {
		it("sends the event it was sending", async () => {
			const sending = proxy.stallOn("XADD");
			const emitted = app.emit("A");
			await sending;

			const stopped = app.stop();
			proxy.resume();
			await Promise.all([stopped, emitted]);

			expect(await sent.payloads()).toEqual(["A"]);
		});
	});

	describe("when the app stops", () => {
		it("logs no error", async () => {
			await app.stop();

			expect(app.logger.errors).toEqual([]);
		});

		it("leaves no timer that holds the process open", async () => {
			await app.stop();

			expect(app.timers.running).toEqual([]);
		});

		it("logs no error for the reclaim it cuts short", async () => {
			const reclaiming = proxy.stallOn("XPENDING");
			app.hangHandlers();
			await received.addDelivered({ payload: "A" });
			await app.startReclaim();
			await reclaiming;

			await app.stopNow();

			expect(app.logger.errors).toEqual([]);
		});
	});

	describe("when the app stops while it handles events", () => {
		it("acknowledges the event that its last read returns", async () => {
			const { id, stopped } = await stopOnLastRead({
				app,
				proxy,
				received,
				payload: "A",
			});

			await stopped;

			expect(await received.isPending(id)).toBe(false);
		});

		it("waits for the handler that still runs after its last read", async () => {
			const release = app.holdHandlers();
			const { id, stopped } = await stopOnLastRead({
				app,
				proxy,
				received,
				payload: "A",
			});

			const pendingWhileHeld = await received.isPending(id);
			release();
			await stopped;

			expect({
				pendingWhileHeld,
				pendingAfterStop: await received.isPending(id),
			}).toEqual({ pendingWhileHeld: true, pendingAfterStop: false });
		});

		it("waits for a listener of dead letters that still runs", async () => {
			const { promise: released, resolve: release } =
				Promise.withResolvers<void>();
			app.options.reclaim.maxDeliveries = 1;
			app.failHandlers();
			app.eventEmitter.on(`dead:${app.receive}`, async () => {
				await released;
				await app.emit("A died");
			});
			await received.addDelivered({ payload: "A" });
			await app.reclaim();
			const lastRead = await stopOnLastRead({
				app,
				proxy,
				received,
				payload: "B",
			});

			const sentWhileHeld = await sent.payloads();
			release();
			await lastRead.stopped;

			expect({
				sentWhileHeld,
				sentAfterStop: await sent.payloads(),
			}).toEqual({ sentWhileHeld: [], sentAfterStop: ["A died"] });
		});

		it("retries no further event", async () => {
			app.failHandlers();
			await received.addDelivered({ payload: "A" });
			await received.addDelivered({ payload: "B" });
			const claiming = proxy.stallOn("XCLAIM");
			await app.startReclaim();
			await claiming;
			const stopped = app.stop();
			await app.untilDraining();

			proxy.resume();
			await stopped;

			expect(app.attempted).toEqual(["A", "B", "A"]);
		});

		it("looks for no further event", async () => {
			app.failHandlers();
			await received.addDelivered({ payload: "A" });
			const claiming = proxy.stallOn("XCLAIM");
			await app.startReclaim();
			await claiming;
			const stopped = app.stop();
			await app.untilDraining();

			proxy.resume();
			proxy.stallOn("XPENDING");

			expect(await stopped).toBeUndefined();
		});

		it("retries no event that a reclaim has found but not claimed", async () => {
			app.failHandlers();
			await received.addDelivered({ payload: "A" });
			const listing = proxy.stallOn("XPENDING");
			await app.startReclaim();
			await listing;
			const stopped = app.stop();
			await app.untilDraining();

			proxy.resume();
			await stopped;

			expect(app.attempted).toEqual(["A"]);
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

			await app.retryRead();

			expect(await arrival).toEqual(["A"]);
		});

		it("sends later events", async () => {
			proxy.acceptNew();

			await app.emit("A");

			expect(await sent.payloads()).toEqual(["A"]);
		});
	});

	describe("when Redis never answers the app", () => {
		let impatient: FakeApp;

		beforeEach(async () => {
			impatient = FakeApp.withOwnStreams();
			impatient.options.redis.url = proxy.url;
			impatient.options.redis.commandOptions = { timeout: 500 };
			await impatient.start();
			proxy.stall();
		});

		afterEach(() => impatient.stopNow());

		it("rejects an emitAsync", async () => {
			const rejection = await rejectionOf(impatient.emit("A"));

			expect(rejection).toBeInstanceOf(TimeoutReadError);
		});

		it("gives up on the reclaim", async () => {
			await impatient.reclaim();

			expect(impatient.logger.errors).toContain(
				`failed to reclaim events of ${impatient.receive}`,
			);
		});
	});

	describe("when Redis goes silent without closing the connections", () => {
		let watchful: FakeApp;
		let stream: StreamDriver;

		beforeEach(async () => {
			watchful = FakeApp.withOwnStreams();
			watchful.options.redis.url = proxy.url;
			watchful.options.redis.pingInterval = 50;
			watchful.options.redis.commandOptions = { timeout: 500 };
			watchful.failHandlers();
			stream = new StreamDriver({
				stream: watchful.receive,
				...watchful.options.stream,
			});
			await Promise.all([watchful.start(), stream.connect()]);
			await stream.addDelivered({ payload: "A" });
		});

		afterEach(() => Promise.all([watchful.stopNow(), stream.disconnect()]));

		describe("and answers on new ones", () => {
			beforeEach(async () => {
				proxy.silence();
				await watchful.untilPingsUnanswered();
			});

			it("sends later events", async () => {
				expect(await watchful.emit("B")).toBeUndefined();
			});

			it("receives later events", async () => {
				await stream.add({ payload: "B" });

				await watchful.retryRead();
				await watchful.untilAttempted("B");

				expect(watchful.attempted).toEqual(["A", "B"]);
			});

			it("reclaims", async () => {
				await watchful.reclaim();

				expect(watchful.attempted).toEqual(["A", "A"]);
			});
		});

		describe("and does not answer on new ones either", () => {
			it("logs no error for the connects that a stop cuts short", async () => {
				proxy.holdNew();
				proxy.silence();
				await watchful.untilPingsUnanswered();
				await watchful.untilReadFails();
				const loggedBefore = [...watchful.logger.errors];

				await watchful.stop();

				expect(watchful.logger.errors).toEqual(loggedBefore);
			});
		});
	});

	describe("when the app sets neither pingInterval nor timeout", () => {
		let untuned: FakeApp;

		beforeEach(async () => {
			untuned = FakeApp.withOwnStreams();
			untuned.options.redis.url = proxy.url;
			jest.useFakeTimers();
			await untuned.start();
		});

		afterEach(async () => {
			jest.useRealTimers();
			await untuned.stopNow();
		});

		it("pings Redis after five seconds", async () => {
			const pinged = proxy.stallOn("PING");

			jest.advanceTimersByTime(5000);

			expect(await pinged).toBeUndefined();
		});

		it("gives Redis five seconds to confirm an event", async () => {
			const sending = proxy.stallOn("XADD");
			const rejection = rejectionOf(untuned.emit("A"));
			await sending;

			jest.advanceTimersByTime(5000);

			expect(await rejection).toBeInstanceOf(TimeoutReadError);
		});
	});

	describe("when pingInterval is 0", () => {
		it("sends no ping", async () => {
			const unwatched = FakeApp.withOwnStreams();
			unwatched.options.redis.url = proxy.url;
			unwatched.options.redis.pingInterval = 0;
			jest.useFakeTimers();
			await unwatched.start();
			proxy.stallOn("PING");

			jest.advanceTimersByTime(5000);
			jest.useRealTimers();
			const emitted = await unwatched.emit("A");
			await unwatched.stop();

			expect(emitted).toBeUndefined();
		});
	});

	describe("when no event arrives for longer than the command timeout", () => {
		it("logs no error", async () => {
			using quiet = await FaultProxy.start(redisUrl);
			const patient = FakeApp.withOwnStreams();
			patient.options.redis.url = quiet.url;
			patient.options.redis.pingInterval = 50;
			patient.options.redis.commandOptions = { timeout: 500 };
			patient.options.stream.readTimeout = 1000;
			await patient.start();

			await quiet.stallOn("XREADGROUP");
			quiet.resume();
			await quiet.stallOn("XREADGROUP");
			quiet.resume();
			await patient.stop();

			expect(patient.logger.errors).toEqual([]);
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
		beforeEach(async () => {
			await received.replaceStream();
			await app.untilReadFails();
		});

		it("waits before it reads again", () => {
			expect(app.logger.errors).toEqual(["failed to read events"]);
		});

		it("receives later events once Redis accepts a read", async () => {
			const arrival = app.eventEmitter.waitFor(app.receive);
			await received.removeStream();
			await received.add({ payload: "A" });

			await app.retryRead();

			expect(await arrival).toEqual(["A"]);
		});
	});

	describe("when the connection ends before a dead letter is acknowledged", () => {
		it("announces the dead letter", async () => {
			app.options.reclaim.maxDeliveries = 1;
			app.failHandlers();
			const id = await received.addDelivered({ payload: "A" });
			const announcement = app.eventEmitter.waitFor(`dead:${app.receive}`);
			const acknowledged = proxy.dropRepliesAfter("XACK");

			await app.startReclaim();
			await acknowledged;
			proxy.sever();

			expect(await announcement).toEqual([
				{ stream: app.receive, messageID: id, message: "A" },
			]);
		});
	});

	describe("when Redis lost its data", () => {
		it("receives the events sent before the group exists again", async () => {
			app.failHandlers();
			await received.addDelivered({ payload: "old" });
			await received.removeStream();
			await app.untilReadFails();
			await received.add({ payload: "A" });
			await received.add({ payload: "B" });

			await app.retryRead();
			await app.untilAttempted("B");

			expect(app.attempted).toEqual(["old", "A", "B"]);
		});
	});

	describe("when Redis lost the consumer group", () => {
		it("receives every event the stream holds", async () => {
			app.failHandlers();
			await received.addDelivered({ payload: "A" });
			await received.removeGroup();
			await app.untilReadFails();
			await received.add({ payload: "B" });

			await app.retryRead();
			await app.untilAttempted("B");

			expect(app.attempted).toEqual(["A", "A", "B"]);
		});
	});
});
