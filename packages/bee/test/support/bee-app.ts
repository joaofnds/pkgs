import { Provider } from "@nestjs/common";
import { EventEmitter2, EventEmitterModule } from "@nestjs/event-emitter";
import { Test, TestingModule } from "@nestjs/testing";
import { Queue } from "bullmq";

import { BeeModule, BeeOptions, BeeService } from "../../src";
import { BeeTesting } from "../../src/testing";
import { FakeLogger } from "./fake-logger";
import { redisOptions } from "./redis-options";

export class BeeApp {
	readonly logger = new FakeLogger();
	readonly testing: BeeTesting;

	private constructor(private readonly module: TestingModule) {
		module.useLogger(this.logger);
		this.testing = new BeeTesting(module.get(BeeService));
	}

	static async create(providers: Provider[], options?: Partial<BeeOptions>) {
		const module = await Test.createTestingModule({
			imports: [
				BeeModule.forRoot({ redisOptions: redisOptions(), ...options }),
				EventEmitterModule.forRoot({ wildcard: true }),
			],
			providers,
		}).compile();

		return new BeeApp(module);
	}

	static async start(providers: Provider[], options?: Partial<BeeOptions>) {
		const app = await BeeApp.create(providers, options);
		await app.init();

		return app;
	}

	async init() {
		await this.module.init();
	}

	async stop() {
		await this.module.close();
	}

	get<T>(provider: new (...args: never[]) => T): T {
		return this.module.get(provider);
	}

	queue(event: string): Queue {
		return this.module.get(BeeService).getQueue(event);
	}

	async emit(event: string, payload: unknown) {
		await this.module.get(EventEmitter2).emitAsync(event, payload);
	}

	/** Runs every job of the event to its end, retries included. */
	async drain(event: string) {
		await this.testing.drainQueue(this.queue(event));
	}
}
