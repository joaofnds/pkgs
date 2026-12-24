import { EventEmitter2 } from "@nestjs/event-emitter";
import { Test, TestingModule } from "@nestjs/testing";
import { StreamsConnectorModule, StreamsConnectorOptions } from "../src";
import { Options } from "../src/types";
import { FakeLogger } from "./fake-logger";

export class FakeApp {
	private readonly CLIENT_COUNT = 3;
	private disconnectedCount = 0;
	app?: TestingModule;
	received: unknown[] = [];
	readonly logger = new FakeLogger();
	name: string;
	send: string;
	receive: string;
	eventEmitter: EventEmitter2;
	options: Options;

	constructor({
		name,
		send,
		receive,
		eventEmitter,
	}: {
		name: string;
		send: string;
		receive: string;
		eventEmitter: EventEmitter2;
	}) {
		this.name = name;
		this.send = send;
		this.receive = receive;
		this.eventEmitter = eventEmitter;

		this.options = {
			eventEmitter: this.eventEmitter,
			redis: {
				name: this.name,
				url: process.env.WORKSPACE_TEST_BROKER_URLS,
				socket: {
					reconnectStrategy: (retries) => this.countDisconnected(retries),
				},
			},
			stream: {
				group: `fake-app-${this.name}`,
				consumer: `fake-app-consumer-${this.name}`,
				readTimeout: 100,
				maxLen: 1,
				deadMaxLen: 1,
			},
			reclaim: {
				interval: 100,
				count: 10,
				throughputThreshold: 10,
				minIdleTime: 100,
				maxDeliveries: 10,
			},
			sendEvents: [{ name: this.send, serialize: (a) => String(a) }],
			receiveEvents: [{ name: this.receive, deserialize: (a) => a }],
		};
	}

	async start() {
		this.app = await Test.createTestingModule({
			imports: [
				StreamsConnectorModule.registerAsync({
					useFactory: () => new StreamsConnectorOptions(this.options),
				}),
			],
		})
			.setLogger(this.logger)
			.compile();

		await this.app.init();

		this.eventEmitter.on(this.receive, async (args) => {
			try {
				await this.handle(args);
			} catch (error) {
				this.eventEmitter.emit("failed");
				throw error;
			}
		});
	}

	async stop() {
		await this.app?.close();
	}

	async emit(args: unknown) {
		await this.eventEmitter.emitAsync(this.send, args);
	}

	async untilDisconnected() {
		await this.eventEmitter.waitFor("disconnected");
	}

	private countDisconnected(retries: number) {
		if (retries === 0) this.disconnectedCount++;
		if (this.disconnectedCount === this.CLIENT_COUNT) {
			this.eventEmitter.emit("disconnected");
		}

		return 100;
	}

	pauseReclaim() {
		this.options.reclaim.throughputThreshold = 0;
	}

	resumeReclaim() {
		this.options.reclaim.throughputThreshold = 10;
	}

	async recoverFromFailure() {
		await this.eventEmitter.waitFor("failed");
		this.handle = FakeApp.prototype.handle;
		await this.eventEmitter.waitFor(this.receive);
	}

	async handle(args: unknown) {
		this.received.push({ event: this.receive, args });
	}
}
