import { type Consumer, type PreparedConsumer } from "../adapter";

export function consumerBySubscription(
	handles: Record<string, () => PreparedConsumer | Promise<PreparedConsumer>>,
): Consumer {
	return { prepare: async (sub) => handles[sub.name]() };
}
