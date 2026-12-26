import { Injectable, OnModuleInit } from "@nestjs/common";

import { SlowStart } from "./slow-start";

@Injectable()
export class BrokenStart extends SlowStart implements OnModuleInit {
	static readonly failure = new Error("the license has expired");

	override async onModuleInit() {
		await super.onModuleInit();

		throw BrokenStart.failure;
	}
}
