import { randomUUID } from "node:crypto";

import { EventEmitter2 } from "@nestjs/event-emitter";
import { Test, TestingModule } from "@nestjs/testing";

import { StreamsConnectorModule, StreamsConnectorOptions } from "../src";
import { NodeTimers } from "../src/node-timers";
import { Options } from "../src/types";
import { FakeLogger } from "./fake-logger";
import { FakeTimers } from "./fake-timers";

export class FakeApp {
	readonly CLIENT_COUNT = 3;
	private readonly READ_RETRY_DELAY_MS = 1000;
	private readonly HANDLER_TIMEOUT_MS = 5000;
	private readonly CLOSE_TIMEOUT_MS = 1000;
	private readonly PING_INTERVAL_MS = 5000;
	private readonly COMMAND_TIMEOUT_MS = 5000;
	private failedRedials = 0;
	private app?: TestingModule;
	private outcome = () => Promise.resolve();
	readonly attempted: unknown[] = [];
	readonly received: unknown[] = [];
	readonly logger = new FakeLogger();
	readonly timers = new FakeTimers();
	readonly eventEmitter = new EventEmitter2();
	readonly name: string;
	readonly send: string;
	readonly receive: string;
	readonly options: Options;

	constructor({
		name,
		send,
		receive,
	}: {
		name: string;
		send: string;
		receive: string;
	}) {
		this.name = name;
		this.send = send;
		this.receive = receive;

		this.options = {
			eventEmitter: this.eventEmitter,
			redis: {
				name,
				url: process.env.WORKSPACE_TEST_BROKER_URLS,
				socket: {
					reconnectStrategy: (retries) => this.countFailedRedial(retries),
				},
			},
			stream: {
				group: `fake-app-${name}`,
				consumer: `fake-app-consumer-${name}`,
				readTimeout: 100,
				maxLen: 1,
				deadMaxLen: 1,
			},
			reclaim: {
				interval: 60_000,
				count: 10,
				throughputThreshold: 10,
				minIdleTime: 0,
				maxDeliveries: 10,
			},
			sendEvents: [{ name: this.send, serialize: (a) => String(a) }],
			receiveEvents: [{ name: this.receive, deserialize: (a) => a }],
		};
	}

	static withOwnStreams() {
		const name = randomUUID();
		return new FakeApp({ name, send: `${name}-sent`, receive: name });
	}

	async start() {
		this.app = await Test.createTestingModule({
			imports: [
				StreamsConnectorModule.registerAsync({
					useFactory: () => new StreamsConnectorOptions(this.options),
				}),
			],
		})
			.overrideProvider(NodeTimers)
			.useValue(this.timers)
			.setLogger(this.logger)
			.compile();

		await this.app.init();

		this.eventEmitter.on(this.receive, (args) => this.handle(args));
	}

	async stop() {
		await this.app?.close();
	}

	/** Stops the app and gives neither a handler nor Redis time to answer. */
	async stopNow() {
		const stopped = this.stop();
		await Promise.race([
			stopped,
			Promise.all([
				this.timers.elapse(this.drainTimeout),
				this.timers.elapse(this.CLOSE_TIMEOUT_MS),
			]),
		]);
		await stopped;
	}

	/** Waits until the app is stopping and waits for its handlers. */
	async untilDraining() {
		await this.timers.untilPaused(this.drainTimeout);
	}

	/** Waits until the app that is stopping waits for its connections to close. */
	async untilClosing() {
		await this.timers.elapse(this.drainTimeout);
		await this.timers.untilPaused(this.CLOSE_TIMEOUT_MS, this.CLIENT_COUNT);
	}

	async emit(args: unknown) {
		await this.eventEmitter.emitAsync(this.send, args);
	}

	failHandlers() {
		this.outcome = () => Promise.reject(new Error("oops"));
	}

	hangHandlers() {
		this.outcome = () => new Promise(() => {});
	}

	/** Makes handlers wait until the returned function is called. */
	holdHandlers() {
		const { promise, resolve } = Promise.withResolvers<void>();
		this.outcome = () => promise;

		return resolve;
	}

	mendHandlers() {
		this.outcome = () => Promise.resolve();
	}

	async untilAttempted(args: unknown) {
		if (this.attempted.includes(args)) return;

		await this.eventEmitter.waitFor(
			this.receive,
			(emitted: unknown) => emitted === args,
		);
	}

	async startReclaim() {
		await this.timers.elapse(
			this.options.reclaim.interval,
			this.options.receiveEvents.length,
		);
	}

	async untilReclaimed() {
		await this.timers.untilPaused(
			this.options.reclaim.interval,
			this.options.receiveEvents.length,
		);
	}

	/** Runs one reclaim of every stream to its end. */
	async reclaim() {
		await this.startReclaim();
		await this.untilReclaimed();
	}

	/** Lets the next ping of each connection fall due. */
	async elapsePingInterval() {
		await this.timers.elapse(this.pingInterval, this.CLIENT_COUNT);
	}

	/** Sends a ping on each connection. */
	async startPings() {
		await this.elapsePingInterval();
		await this.timers.untilPaused(this.pingStep, this.CLIENT_COUNT);
	}

	/** Waits until as many connections wait for their next ping. */
	async untilPingsEnd(connections = this.CLIENT_COUNT) {
		await this.timers.untilPaused(this.pingInterval, connections);
	}

	/** Gives no ping that is on its way more time for an answer. */
	async missPings() {
		await this.timers.advance(
			this.commandTimeout + this.options.stream.readTimeout + this.pingStep,
		);
		await this.untilPingsEnd();
	}

	async untilReadFails() {
		await this.timers.untilPausedBeforeRetry(this.READ_RETRY_DELAY_MS);
	}

	async retryRead() {
		await this.timers.elapseBeforeRetry(this.READ_RETRY_DELAY_MS);
	}

	/** Waits until each connection has ended and the first dial for a new one has failed. */
	async untilRedialsFail() {
		await this.eventEmitter.waitFor("redials failed");
	}

	private get commandTimeout() {
		return (
			this.options.redis.commandOptions?.timeout ?? this.COMMAND_TIMEOUT_MS
		);
	}

	private get pingInterval() {
		return this.options.redis.pingInterval ?? this.PING_INTERVAL_MS;
	}

	private get pingStep() {
		return this.commandTimeout / 5;
	}

	private get drainTimeout() {
		return this.options.stream.readTimeout + this.HANDLER_TIMEOUT_MS;
	}

	private countFailedRedial(retries: number) {
		if (retries === 1) this.failedRedials++;
		if (this.failedRedials === this.CLIENT_COUNT) {
			this.eventEmitter.emit("redials failed");
		}

		return 100;
	}

	private async handle(args: unknown) {
		this.attempted.push(args);

		await this.outcome();

		this.received.push(args);
	}
}
