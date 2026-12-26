import { DynamicModule, Module } from "@nestjs/common";

import { BeeConfig, BeeOptions } from "./config";
import { BeeService } from "./service";

@Module({})
export class BeeModule {
	static forRoot(options: BeeOptions): DynamicModule {
		return {
			module: BeeModule,
			providers: [
				{ provide: BeeConfig, useValue: new BeeConfig(options) },
				BeeService,
			],
			exports: [BeeService],
		};
	}
}
