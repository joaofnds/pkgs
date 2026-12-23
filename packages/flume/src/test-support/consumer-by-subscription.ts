import { type Consumer, type PreparedConsumer } from "../index";

export function consumerBySubscription(
	handles: Record<string, () => PreparedConsumer | Promise<PreparedConsumer>>,
): Consumer {
	return { prepare: async (sub) => handles[sub.name]() };
}
