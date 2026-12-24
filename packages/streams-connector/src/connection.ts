import {
	Inject,
	Injectable,
	OnApplicationBootstrap,
	OnApplicationShutdown,
} from "@nestjs/common";
import { NodeTimers } from "./node-timers";
import { StreamsConnectorOptions } from "./options";
import { SupervisedClient } from "./supervised-client";
import type { Timers } from "./timers";

@Injectable()
export class RedisConnection
	implements OnApplicationBootstrap, OnApplicationShutdown
{
	private readonly COMMAND_TIMEOUT_MS = 5000;
	private readonly PING_INTERVAL_MS = 5000;
	private readonly reader: SupervisedClient;
	private readonly writer: SupervisedClient;
	private readonly reclaimer: SupervisedClient;

	constructor(
		private readonly options: StreamsConnectorOptions,
		@Inject(NodeTimers) private readonly timers: Timers,
	) {
		this.writer = this.clientFor();
		this.reclaimer = this.clientFor();
		// without readTimeout, a ping that waits behind the blocking read fails
		this.reader = this.clientFor({ blockingFor: options.stream.readTimeout });
	}

	get readClient() {
		return this.reader.current;
	}

	get writeClient() {
		return this.writer.current;
	}

	get reclaimClient() {
		return this.reclaimer.current;
	}

	async onApplicationBootstrap() {
		await Promise.all([
			this.reader.start(),
			this.writer.start(),
			this.reclaimer.start(),
		]);
	}

	async onApplicationShutdown() {
		await Promise.allSettled([
			this.reader.stop(),
			this.writer.stop(),
			this.reclaimer.stop(),
		]);
	}

	private clientFor({ blockingFor = 0 } = {}) {
		const { redis } = this.options;
		const { timeout = this.COMMAND_TIMEOUT_MS } = redis.commandOptions ?? {};

		return new SupervisedClient(
			{
				...redis,
				pingInterval: redis.pingInterval ?? this.PING_INTERVAL_MS,
				commandOptions: {
					...redis.commandOptions,
					rejectInFlight: true,
					timeout: timeout + blockingFor,
				},
			},
			timeout,
			this.timers,
		);
	}
}
