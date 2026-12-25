import {
	Event,
	EventHandler,
	Flume,
	SubscriptionTarget,
	TypedTopic,
} from "../index";
import { PlacedOrder, placedOrders } from "../test-support/placed-orders";

interface CancelledOrder extends PlacedOrder {
	readonly reason: string;
}

declare const flume: Flume;
declare const order: PlacedOrder;
declare const placedHandler: EventHandler<PlacedOrder>;
declare const cancelledHandler: EventHandler<CancelledOrder>;
declare const anyHandler: EventHandler;

declare const eitherTopic: string | TypedTopic<PlacedOrder>;

const target = { topic: placedOrders, subscription: "charge" };
const plainTarget = { topic: "orders", subscription: "charge" };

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

	// @ts-expect-error Naming the type does not check the payload either.
	flume.on<PlacedOrder>(plainTarget, placedHandler);

	// @ts-expect-error A topic that may be a plain name may go unchecked.
	flume.on({ topic: eitherTopic, subscription: "charge" }, placedHandler);
}

export function targetOfTypedTopics(): void {
	// @ts-expect-error A target of typed topics cannot hold a plain name.
	const named: SubscriptionTarget<TypedTopic<PlacedOrder>> = plainTarget;

	flume.on(named, placedHandler);
}

export async function nameWithoutParse(): Promise<void> {
	// @ts-expect-error A typed topic says how its payload is checked.
	await flume.emit({ name: "orders" }, order);
}
