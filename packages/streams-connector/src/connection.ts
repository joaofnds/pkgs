import {
	Injectable,
	Logger,
	OnApplicationBootstrap,
	OnApplicationShutdown,
} from "@nestjs/common";
import { createClient } from "redis";
import { StreamsConnectorOptions } from "./options";

@Injectable()
export class RedisConnection
	implements OnApplicationBootstrap, OnApplicationShutdown
{
	private readonly QUIT_TIMEOUT_MS = 1000;
	private readonly logger = new Logger(RedisConnection.name);
	readonly readClient: ReturnType<typeof createClient>;
	readonly writeClient: ReturnType<typeof createClient>;
	readonly reclaimClient: ReturnType<typeof createClient>;

	constructor(private readonly options: StreamsConnectorOptions) {
		this.readClient = createClient(options.redis);
		this.writeClient = createClient(options.redis);
		this.reclaimClient = createClient(options.redis);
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
		if (!client.isReady) return client.destroy();

		const deadline = setTimeout(
			() => client.destroy(),
			this.options.stream.readTimeout + this.QUIT_TIMEOUT_MS,
		);

		await client.quit().finally(() => clearTimeout(deadline));
	}
}
