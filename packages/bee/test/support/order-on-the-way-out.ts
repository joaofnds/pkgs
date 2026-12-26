import { BeforeApplicationShutdown, Injectable } from "@nestjs/common";
import { EventEmitter2 } from "@nestjs/event-emitter";

import { ORDER_PLACED } from "./order-placed";

/** Places an order while the app stops, as a request that still runs can. */
@Injectable()
export class OrderOnTheWayOut implements BeforeApplicationShutdown {
	constructor(private readonly emitter: EventEmitter2) {}

	async beforeApplicationShutdown() {
		await this.emitter.emitAsync(ORDER_PLACED, { orderId: "last" });
	}
}
