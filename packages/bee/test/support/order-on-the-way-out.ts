import { Injectable, OnApplicationShutdown } from "@nestjs/common";
import { EventEmitter2 } from "@nestjs/event-emitter";

import { ORDER_PLACED } from "./order-placed";

/** Places an order as late in a stop as an app can. */
@Injectable()
export class OrderOnTheWayOut implements OnApplicationShutdown {
	constructor(private readonly emitter: EventEmitter2) {}

	async onApplicationShutdown() {
		await this.emitter.emitAsync(ORDER_PLACED, { orderId: "last" });
	}
}
