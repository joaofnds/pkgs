import {
	Inject,
	Injectable,
	Logger,
	OnApplicationBootstrap,
	OnApplicationShutdown,
} from "@nestjs/common";
import { createClient, TimeoutReadError } from "redis";
import { NodeTimers } from "./node-timers";
import { StreamsConnectorOptions } from "./options";
import type { Timers } from "./timers";

@Injectable()
export class RedisConnection
	implements OnApplicationBootstrap, OnApplicationShutdown
{
	private readonly COMMAND_TIMEOUT_MS = 5000;
	private readonly PING_INTERVAL_MS = 5000;
	private readonly CLOSE_TIMEOUT_MS = 1000;
	private readonly logger = new Logger(RedisConnection.name);
	readonly readClient: ReturnType<typeof createClient>;
	readonly writeClient: ReturnType<typeof createClient>;
	readonly reclaimClient: ReturnType<typeof createClient>;

	constructor(
		private readonly options: StreamsConnectorOptions,
		@Inject(NodeTimers) private readonly timers: Timers,
	) {
		const { timeout = this.COMMAND_TIMEOUT_MS } =
			options.redis.commandOptions ?? {};
		this.writeClient = this.boundedClient(timeout);
		this.reclaimClient = this.boundedClient(timeout);
		// without readTimeout, a ping that waits behind the blocking read fails
		this.readClient = this.boundedClient(timeout + options.stream.readTimeout);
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
		const { redis } = this.options;

		return createClient({
			pingInterval: this.PING_INTERVAL_MS,
			...redis,
			commandOptions: {
				...redis.commandOptions,
				rejectInFlight: true,
				timeout,
			},
		});
	}

	private async connect(client: ReturnType<typeof createClient>) {
		await client.connect();

		client.on("error", (error) => {
			this.logger.error("the connection to Redis failed", error);
			if (error instanceof TimeoutReadError) this.reconnect(client);
		});
		client.on("terminated", (cause) => this.endProcess(cause));
	}

	private async reconnect(client: ReturnType<typeof createClient>) {
		client.destroy();

		try {
			await client.connect();
		} catch (error) {
			this.logger.error("failed to connect to Redis again", error);
		}
	}

	private endProcess(cause: Error) {
		// thrown from the listener itself, it is swallowed while the client reconnects
		queueMicrotask(() => {
			throw cause;
		});
	}

	private async disconnect(client: ReturnType<typeof createClient>) {
		if (client.isReady) await this.closeInTime(client);

		client.destroy();
	}

	private async closeInTime(client: ReturnType<typeof createClient>) {
		const closed = new AbortController();
		const deadline = this.timers.pause(
			this.options.stream.readTimeout + this.CLOSE_TIMEOUT_MS,
			closed.signal,
		);

		await Promise.race([client.close(), deadline]).finally(() =>
			closed.abort(),
		);
	}
}
