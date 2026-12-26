import { Injectable, OnModuleInit } from "@nestjs/common";

import { BeeService } from "../../src";
import { PRICE_CHANGED } from "./refresh-price";

/** Starts only once a worker has taken the job that waits for the app. */
@Injectable()
export class SlowStart implements OnModuleInit {
	constructor(private readonly bee: BeeService) {}

	async onModuleInit() {
		const queue = this.bee.getQueue(PRICE_CHANGED);

		let waiting: number;
		do {
			waiting = await queue.getWaitingCount();
		} while (waiting > 0);
	}
}
