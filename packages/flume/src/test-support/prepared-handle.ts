import { ConsumerLifetime, type PreparedConsumer } from "../index";

export function preparedHandle({
	activate,
	stop,
}: {
	readonly activate?: () => Promise<void>;
	readonly stop?: () => Promise<void>;
} = {}): PreparedConsumer & { readonly lifetime: ConsumerLifetime } {
	const lifetime = new ConsumerLifetime("starting");
	return {
		lifetime,
		activate: activate ?? (async () => lifetime.run()),
		stop: stop ?? (async () => lifetime.stop()),
	};
}
