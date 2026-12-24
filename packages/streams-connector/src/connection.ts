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
		return new SupervisedClient(
			{
				...this.options.redis,
				pingInterval: this.options.pingInterval,
				commandOptions: {
					...this.options.redis.commandOptions,
					rejectInFlight: true,
					timeout: this.options.commandTimeout + blockingFor,
				},
			},
			this.options.commandTimeout,
			this.timers,
		);
	}
}
