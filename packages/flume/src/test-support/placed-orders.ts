import { TypedTopic } from "../index";

export interface PlacedOrder {
	readonly orderId: string;
	readonly placedAt: Date;
}

export const placedOrders: TypedTopic<PlacedOrder> = {
	name: "orders",
	parse: (payload) => {
		if (
			typeof payload !== "object" ||
			payload === null ||
			!("orderId" in payload) ||
			typeof payload.orderId !== "string" ||
			!("placedAt" in payload) ||
			typeof payload.placedAt !== "string"
		) {
			throw new TypeError("a placed order has an orderId and a placedAt");
		}

		return { orderId: payload.orderId, placedAt: new Date(payload.placedAt) };
	},
};
