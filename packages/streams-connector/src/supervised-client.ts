import { Logger } from "@nestjs/common";
import { createClient, RedisClientOptions, TimeoutReadError } from "redis";
import type { Timers } from "./timers";
import { waitAtMost } from "./wait-at-most";

/** A client that another one replaces when Redis stays silent on its connection. */
export class SupervisedClient {
	private readonly CLOSE_TIMEOUT_MS = 1000;
	private readonly logger = new Logger(SupervisedClient.name);
	private handshake = new AbortController();
	private client: ReturnType<typeof createClient>;

	constructor(
		private readonly options: RedisClientOptions,
		private readonly handshakeTimeout: number,
		private readonly timers: Timers,
	) {
		this.client = this.create();
	}

	get current() {
		return this.client;
	}

	async start() {
		try {
			await this.client.connect();
		} catch (error) {
			this.discard();
			throw error;
		}

		this.recoverFromErrors();
	}

	async stop() {
		if (this.client.isReady) {
			await waitAtMost(this.CLOSE_TIMEOUT_MS, this.client.close(), this.timers);
		}

		this.discard();
	}

	private create() {
		const client = createClient(this.options);
		client.on("connect", () => this.replaceUnlessReady());
		client.on("ready", () => this.handshake.abort());

		return client;
	}

	private recoverFromErrors() {
		this.client.on("error", (error) => {
			this.handshake.abort();
			this.logger.error("the connection to Redis failed", error);
			if (error instanceof TimeoutReadError) this.replace();
		});
		this.client.on("terminated", (cause) => this.endProcess(cause));
	}

	private async replaceUnlessReady() {
		this.handshake = new AbortController();
		const signal = this.handshake.signal;
		await this.timers.pause(this.handshakeTimeout, signal);
		if (signal.aborted) return;

		this.logger.error("Redis accepted a connection and did not answer on it");
		this.replace();
	}

	private replace() {
		this.discard();
		this.client = this.create();
		this.recoverFromErrors();
		// without the catch, a stop that cuts the connect short crashes the process
		this.client.connect().catch(() => {});
	}

	private discard() {
		this.handshake.abort();
		this.client.destroy();
	}

	private endProcess(cause: Error) {
		// thrown from the listener itself, it is swallowed while the client reconnects
		queueMicrotask(() => {
			throw cause;
		});
	}
}
