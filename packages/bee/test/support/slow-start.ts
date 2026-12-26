import { setTimeout } from "node:timers/promises";

import { Injectable, OnModuleInit } from "@nestjs/common";

/** Holds the start for long enough that a worker could take a job too early. */
@Injectable()
export class SlowStart implements OnModuleInit {
	async onModuleInit() {
		await setTimeout(100);
	}
}
