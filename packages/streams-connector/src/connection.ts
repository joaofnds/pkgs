import {
	Inject,
	Injectable,
	Logger,
	OnApplicationBootstrap,
	OnApplicationShutdown,
} from "@nestjs/common";
import { createClient, TimeoutError, TimeoutReadError } from "redis";
import { NodeTimers } from "./node-timers";
import { StreamsConnectorOptions } from "./options";
import type { Timers } from "./timers";
import { waitAtMost } from "./wait-at-most";

@Injectable()
export class RedisConnection
	implements OnApplicationBootstrap, OnApplicationShutdown
{
	private readonly CLOSE_TIMEOUT_MS = 1000;
	private readonly logger = new Logger(RedisConnection.name);
	readonly readClient: ReturnType<typeof createClient>;
	readonly writeClient: ReturnType<typeof createClient>;
	readonly reclaimClient: ReturnType<typeof createClient>;
	private readonly suspects = new Set<ReturnType<typeof createClient>>();

	constructor(
		private readonly options: StreamsConnectorOptions,
		@Inject(NodeTimers) private readonly timers: Timers,
	) {
		this.writeClient = this.boundedClient(options.commandTimeout);
		this.reclaimClient = this.boundedClient(options.commandTimeout);
		// without readTimeout, a ping that waits behind the blocking read fails
		this.readClient = this.boundedClient(
			options.commandTimeout + options.stream.readTimeout,
		);
	}

	async onApplicationBootstrap() {
		await Promise.all([
			this.connect(this.readClient),
			this.connect(this.writeClient),
			this.connect(this.reclaimClient),
		]);
	}

	async onApplicationShutdown() {
		await Promise.allSettled([
			this.disconnect(this.readClient),
			this.disconnect(this.writeClient),
			this.disconnect(this.reclaimClient),
		]);
	}

	private boundedClient(timeout: number) {
		return createClient({
			...this.options.redis,
			pingInterval: this.options.pingInterval,
			commandOptions: { rejectInFlight: true, timeout },
		});
	}

	private async connect(client: ReturnType<typeof createClient>) {
		await client.connect();

		client.on("ping-interval", () => this.suspects.delete(client));
		client.on("error", (error) => {
			this.logger.error("the connection to Redis failed", error);

			const isTimeout =
				error instanceof TimeoutError || error instanceof TimeoutReadError;
			if (isTimeout && client.isReady) this.suspect(client);
		});
		client.on("terminated", (cause) => this.endProcess(cause));
	}

	private suspect(client: ReturnType<typeof createClient>) {
		// replaced at the first timeout, a healthy connection is lost when the process pauses
		if (this.suspects.delete(client)) this.reconnect(client);
		else this.suspects.add(client);
	}

	private reconnect(client: ReturnType<typeof createClient>) {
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
