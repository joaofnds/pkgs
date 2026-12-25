import { ConsumerLifetime, type PreparedConsumer } from "../adapter";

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
