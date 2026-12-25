import { afterEach, beforeEach, describe, expect, it, jest } from "bun:test";
import { ChildProcess, fork } from "node:child_process";
import { once } from "node:events";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { FaultProxy, rejectionOf } from "@joaofnds/flume-test-support";
import { DisconnectsClientError, ErrorReply, TimeoutReadError } from "redis";
import { blockProcess } from "./block-process";
import { FakeApp } from "./fake-app";
import { MaintenanceAnnouncer } from "./maintenance-announcer";
import { PingRefuser } from "./ping-refuser";
import { stopOnLastRead } from "./stop-on-last-read";
import { StreamDriver } from "./stream-driver";
import { until } from "./until";

describe("connection to Redis", () => {
	const UNANSWERED_PING = "Redis did not answer a ping in time";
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

	describe("when Redis accepts connections and answers them a minute later", () => {
		afterEach(() => {
			jest.useRealTimers();
		});

		it("starts once Redis answers", async () => {
			const late = FakeApp.withOwnStreams();
			late.options.redis.url = proxy.url;
			const greeted = proxy.stallOn("HELLO");
			jest.useFakeTimers();
			const starting = late.start();
			await greeted;

			jest.advanceTimersByTime(60_000);
			late.timers.advance(60_000);
			proxy.resume();
			const started = await starting;
			await late.stop();

			expect(started).toBeUndefined();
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
		beforeEach(async () => {
			app.failHandlers();
			await received.addDelivered({ payload: "A" });
		});

		describe("and answers on new ones", () => {
			beforeEach(async () => {
				proxy.silence();
				await app.missPings();
			});

			it("sends later events", async () => {
				expect(await app.emit("B")).toBeUndefined();
			});

			it("logs that a ping went unanswered", () => {
				expect(app.logger.errors).toContain(UNANSWERED_PING);
			});

			it("receives later events", async () => {
				await received.untilReadEnds(app.name);
				await received.add({ payload: "B" });

				await app.retryRead();
				await app.untilAttempted("B");

				expect(app.attempted).toEqual(["A", "B"]);
			});

			it("reclaims", async () => {
				await app.reclaim();

				expect(app.attempted).toEqual(["A", "A"]);
			});
		});

		describe("and answers on new ones later", () => {
			it("sends later events", async () => {
				proxy.stall();
				proxy.silence();
				await app.missPings();

				proxy.resume();

				expect(await app.emit("B")).toBeUndefined();
			});
		});

		describe("and does not answer on new ones either", () => {
			it("logs no error for the connects that a stop cuts short", async () => {
				proxy.holdNew();
				proxy.silence();
				await app.missPings();
				await app.untilReadFails();
				await until(() => proxy.connectionsHeld === app.CLIENT_COUNT);
				const loggedBefore = Array.from(app.logger.errors);

				await app.stop();

				expect(app.logger.errors).toEqual(loggedBefore);
			});
		});
	});

	describe("when a ping is due", () => {
		it("keeps the connections on which Redis refuses it", async () => {
			const refused = FakeApp.withOwnStreams();
			refused.options.redis.url = proxy.url;
			proxy.filterConnections(() => new PingRefuser());
			await refused.start();

			await refused.startPings();
			await refused.untilPingsEnd();
			await refused.stop();

			expect(refused.logger.errors).toEqual([]);
		});

		it("leaves a connection that ends before the answer to the driver", async () => {
			const pinged = proxy.stallOn("PING");
			await app.startPings();
			await pinged;

			proxy.sever();
			await app.untilPingsEnd();

			expect(app.logger.errors).not.toContain(UNANSWERED_PING);
		});

		it("replaces a connection too full to send it", async () => {
			const crowded = FakeApp.withOwnStreams();
			crowded.options.redis.url = proxy.url;
			crowded.options.redis.commandOptions = { timeout: 50 };
			await crowded.start();
			const filled = proxy.stopReadingAfter("XADD");
			const rejections = Promise.all([
				rejectionOf(crowded.emit("A".repeat(8_000_000))),
				rejectionOf(crowded.emit("B")),
			]);
			await filled;

			await crowded.startPings();
			await crowded.untilPingsEnd();
			await rejections;
			const emitted = await crowded.emit("C");
			await crowded.stop();

			expect(emitted).toBeUndefined();
		});

		it("asks nothing while Redis is away", async () => {
			const disconnected = app.untilDisconnected();
			proxy.close();
			await disconnected;

			await app.startPings();

			expect(await app.untilPingsEnd()).toBeUndefined();
		});
	});

	describe("when the answer to a ping takes longer than the timeout of a command", () => {
		let hasty: FakeApp;

		beforeEach(() => {
			hasty = FakeApp.withOwnStreams();
			hasty.options.redis.url = proxy.url;
			hasty.options.redis.commandOptions = { timeout: 50 };
		});

		afterEach(() => hasty.stopNow());

		it("keeps the connections", async () => {
			await hasty.start();
			const pinged = proxy.stallOn("PING");
			await hasty.startPings();
			await pinged;
			await rejectionOf(hasty.emit("A"));

			proxy.resume();
			await hasty.untilPingsEnd();

			expect(hasty.logger.errors).not.toContain(UNANSWERED_PING);
		});

		it("keeps the connections while Redis announces its maintenance", async () => {
			hasty.options.redis.maintRelaxedCommandTimeout = 50;
			proxy.filterConnections(() => new MaintenanceAnnouncer());
			await hasty.start();
			const pinged = proxy.stallOn("PING");
			await hasty.startPings();
			await pinged;
			await rejectionOf(hasty.emit("A"));

			proxy.resume();
			await hasty.untilPingsEnd();

			expect(hasty.logger.errors).not.toContain(UNANSWERED_PING);
		});
	});

	describe("when the process is blocked while a ping is on its way", () => {
		let blocked: FakeApp;

		beforeEach(async () => {
			blocked = FakeApp.withOwnStreams();
			blocked.options.redis.url = proxy.url;
			blocked.options.redis.commandOptions = { timeout: 50 };
			await blocked.start();
		});

		afterEach(() => blocked.stopNow());

		it("reads an answer that arrived meanwhile before it judges the connection", async () => {
			const answered = proxy.holdRepliesAfter("PING");
			await blocked.startPings();
			await answered;
			await blocked.untilPingsEnd(blocked.CLIENT_COUNT - 1);

			proxy.resume();
			blockProcess(20);
			blocked.endPingWaits();
			await blocked.untilPingsEnd();

			expect(blocked.logger.errors).not.toContain(UNANSWERED_PING);
		});

		it("gives Redis the whole wait once the ping is sent", async () => {
			const turned = setImmediate();
			await blocked.startPings();
			await turned;

			blocked.endPingWaits();
			await blocked.untilPingsEnd();

			expect(blocked.logger.errors).not.toContain(UNANSWERED_PING);
		});
	});

	describe("when the app does not set the timeout of a command", () => {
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

		it("gives Redis five seconds to confirm an event", async () => {
			const sending = proxy.stallOn("XADD");
			const rejection = rejectionOf(untuned.emit("A"));
			await sending;

			jest.advanceTimersByTime(5000);

			expect(await rejection).toBeInstanceOf(TimeoutReadError);
		});
	});

	describe("when the app sets pingInterval", () => {
		afterEach(() => {
			jest.useRealTimers();
		});

		it("leaves the driver without pings of its own", async () => {
			const watched = FakeApp.withOwnStreams();
			watched.options.redis.url = proxy.url;
			watched.options.redis.pingInterval = 5000;
			jest.useFakeTimers();
			await watched.start();
			proxy.stallOn("PING");

			jest.advanceTimersByTime(5000);
			const emitted = await watched.emit("A");
			await watched.stop();

			expect(emitted).toBeUndefined();
		});
	});

	describe("when pingInterval is 0", () => {
		it("waits for no ping", async () => {
			const unwatched = FakeApp.withOwnStreams();
			unwatched.options.redis.pingInterval = 0;
			await unwatched.start();

			const running = unwatched.timers.running;
			await unwatched.stop();

			expect(running).not.toContain(0);
		});
	});

	describe("when no event arrives for longer than the timeout of a command", () => {
		it("logs no error", async () => {
			using quiet = await FaultProxy.start(redisUrl);
			const patient = FakeApp.withOwnStreams();
			patient.options.redis.url = quiet.url;
			patient.options.redis.commandOptions = { timeout: 50 };
			patient.options.stream.readTimeout = 500;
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
