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

@Injectable()
export class RedisConnection
	implements OnApplicationBootstrap, OnApplicationShutdown
{
	private readonly CLOSE_TIMEOUT_MS = 1000;
	private readonly logger = new Logger(RedisConnection.name);
	readonly readClient: ReturnType<typeof createClient>;
	readonly writeClient: ReturnType<typeof createClient>;
	readonly reclaimClient: ReturnType<typeof createClient>;

	constructor(
		private readonly options: StreamsConnectorOptions,
		@Inject(NodeTimers) private readonly timers: Timers,
	) {
		const bounded = {
			...options.redis,
			commandOptions: { rejectInFlight: true, ...options.redis.commandOptions },
		};
		// bounded as well, the driver's ping would time out behind the blocking read
		this.readClient = createClient(options.redis);
		this.writeClient = createClient(bounded);
		this.reclaimClient = createClient(bounded);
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

	private async connect(client: ReturnType<typeof createClient>) {
		await client.connect();

		client.on("error", (error) =>
			this.logger.error("the connection to Redis failed", error),
		);
		client.on("terminated", (cause) => this.endProcess(cause));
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
