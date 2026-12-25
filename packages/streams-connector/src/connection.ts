import {
	Inject,
	Injectable,
	Logger,
	OnApplicationBootstrap,
	OnApplicationShutdown,
} from "@nestjs/common";
import { createClient } from "redis";
import { NodeTimers } from "./node-timers";
import { StreamsConnectorOptions } from "./options";
import type { Timers } from "./timers";
import { waitAtMost } from "./wait-at-most";

@Injectable()
export class RedisConnection
	implements OnApplicationBootstrap, OnApplicationShutdown
{
	private readonly CLOSE_TIMEOUT_MS = 1000;
	private readonly PING_WAIT_STEPS = 5;
	private readonly logger = new Logger(RedisConnection.name);
	readonly readClient: ReturnType<typeof createClient>;
	readonly writeClient: ReturnType<typeof createClient>;
	readonly reclaimClient: ReturnType<typeof createClient>;
	private readonly stopping = new AbortController();

	constructor(
		private readonly options: StreamsConnectorOptions,
		@Inject(NodeTimers) private readonly timers: Timers,
	) {
		this.readClient = this.boundedClient();
		this.writeClient = this.boundedClient();
		this.reclaimClient = this.boundedClient();
	}

	async onApplicationBootstrap() {
		await Promise.all([
			this.connect(this.readClient),
			this.connect(this.writeClient),
			this.connect(this.reclaimClient),
		]);

		if (this.options.pingInterval > 0) this.watchConnections();
	}

	async onApplicationShutdown() {
		this.stopping.abort();

		await Promise.allSettled([
			this.disconnect(this.readClient),
			this.disconnect(this.writeClient),
			this.disconnect(this.reclaimClient),
		]);
	}

	private boundedClient() {
		return createClient({
			...this.options.redis,
			pingInterval: 0,
			commandOptions: {
				rejectInFlight: true,
				timeout: this.options.commandTimeout,
			},
		});
	}

	private async connect(client: ReturnType<typeof createClient>) {
		await client.connect();

		client.on("error", (error) =>
			this.logger.error("the connection to Redis failed", error),
		);
		client.on("terminated", (cause) => this.endProcess(cause));
	}

	private watchConnections() {
		const pingTimeout = this.options.commandTimeout;

		this.watch(this.writeClient, pingTimeout);
		this.watch(this.reclaimClient, pingTimeout);
		// without readTimeout, a ping that waits behind the blocking read fails
		this.watch(this.readClient, pingTimeout + this.options.stream.readTimeout);
	}

	private async watch(
		client: ReturnType<typeof createClient>,
		pingTimeout: number,
	) {
		while (true) {
			await this.timers.pause(this.options.pingInterval, this.stopping.signal);
			if (this.stopping.signal.aborted) return;
			if (!client.isReady) continue;

			const isSettled = await this.ping(client, pingTimeout);
			if (isSettled || this.stopping.signal.aborted) continue;

			if (client.isReady) this.reconnect(client);
		}
	}

	private async ping(client: ReturnType<typeof createClient>, timeout: number) {
		const step = this.options.commandTimeout / this.PING_WAIT_STEPS;
		const settled = new AbortController();
		const settle = () => settled.abort();

		client
			.sendCommand(["PING"], {
				asap: true,
				rejectInFlight: false,
				timeout: undefined,
			})
			.then(settle, settle);

		// in one long wait, a process that was blocked blames Redis for its own silence
		for (let waited = 0; waited < timeout; waited += step) {
			await this.timers.pause(step, settled.signal);
			if (settled.signal.aborted) return true;
		}

		return false;
	}

	private reconnect(client: ReturnType<typeof createClient>) {
		this.logger.error("Redis did not answer a ping in time");

		client.destroy();
		// without the catch, a stop that cuts the connect short crashes the process
		client.connect().catch(() => {});
	}

	private endProcess(cause: Error) {
		// thrown from the listener itself, it is swallowed while the client reconnects
		queueMicrotask(() => {
			throw cause;
		});
	}

	private async disconnect(client: ReturnType<typeof createClient>) {
		if (client.isReady) {
			await waitAtMost(this.CLOSE_TIMEOUT_MS, client.close(), this.timers);
		}

		client.destroy();
	}
}
