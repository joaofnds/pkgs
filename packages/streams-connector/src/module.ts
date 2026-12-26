import { Abstract, DynamicModule, Type } from "@nestjs/common";

import { RedisConnection } from "./connection";
import { DeadLetters } from "./dead-letters";
import { NodeTimers } from "./node-timers";
import { StreamsConnectorOptions } from "./options";
import { StreamsService } from "./service";
import { SystemRandom } from "./system-random";

export interface StreamsConnectorModuleAsyncOptions {
	useFactory: (
		...args: unknown[]
	) => StreamsConnectorOptions | Promise<StreamsConnectorOptions>;
	inject?: Array<Type<unknown> | Abstract<unknown>>;
}

export class StreamsConnectorModule {
	static registerAsync(
		options: StreamsConnectorModuleAsyncOptions,
	): DynamicModule {
		return {
			module: StreamsConnectorModule,
			providers: [
				{
					provide: StreamsConnectorOptions,
					useFactory: options.useFactory,
					inject: options.inject,
				},
				SystemRandom,
				NodeTimers,
				RedisConnection,
				DeadLetters,
				StreamsService,
			],
		};
	}
}
