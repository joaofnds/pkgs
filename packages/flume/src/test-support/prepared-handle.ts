import { ConsumerLifetime, type PreparedConsumer } from "../index";

export function preparedHandle(
	stop: () => Promise<void> = async () => {},
): PreparedConsumer & { lifetime: ConsumerLifetime } {
	const lifetime = new ConsumerLifetime("starting");
	return {
		lifetime,
		async activate() {
			lifetime.run();
		},
		stop,
	};
}
