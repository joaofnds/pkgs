import { DynamicModule, FactoryProvider } from "@nestjs/common";

import { RedisConnection } from "./connection";
import { DeadLetters } from "./dead-letters";
import { NodeTimers } from "./node-timers";
import { StreamsConnectorOptions } from "./options";
import { StreamsService } from "./service";
import { SystemRandom } from "./system-random";

export type StreamsConnectorModuleAsyncOptions = Pick<
	FactoryProvider<StreamsConnectorOptions>,
	"useFactory" | "inject"
>;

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
