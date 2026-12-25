import { Event, EventHandler, Flume } from "../index";
import { PlacedOrder, placedOrders } from "../test-support/placed-orders";

interface CancelledOrder extends PlacedOrder {
	readonly reason: string;
}

declare const flume: Flume;
declare const order: PlacedOrder;
declare const placedHandler: EventHandler<PlacedOrder>;
declare const cancelledHandler: EventHandler<CancelledOrder>;
declare const anyHandler: EventHandler;

const target = { topic: placedOrders, subscription: "charge" };

export async function typedTopic(): Promise<void> {
	flume.topic(placedOrders);
	flume.on(target, placedHandler);
	flume.on(target, anyHandler);
	flume.on(target, {
		handle: async ({ payload }) => {
			payload.placedAt satisfies Date;
		},
	});
	await flume.emit(placedOrders, order);
	await flume.retire([target, { topic: placedOrders }]);

	// @ts-expect-error An emit's payload has every field the topic's type names.
	await flume.emit(placedOrders, { orderId: "ord_1" });

	// @ts-expect-error A handler cannot ask for a field the topic's type leaves out.
	flume.on(target, cancelledHandler);

	flume.on(target, {
		// @ts-expect-error Neither can one written as a method.
		async handle(_event: Event<CancelledOrder>) {},
	});
}

export async function plainName(): Promise<void> {
	flume.on({ topic: "orders", subscription: "charge" }, anyHandler);
	await flume.emit("orders", order);

	// @ts-expect-error Nothing checks a plain name's payload, so its type is unknown.
	flume.on({ topic: "orders", subscription: "charge" }, placedHandler);
}

export async function nameWithoutParse(): Promise<void> {
	// @ts-expect-error A typed topic says how its payload is checked.
	await flume.emit({ name: "orders" }, order);
}
