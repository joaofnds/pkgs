import { BrokerFactory } from "@joaofnds/flume";
import { FakeServer } from "@joaofnds/flume/testing";

export function failingItsClose(
	server: FakeServer,
	failure: Error,
): BrokerFactory {
	return (instance) => {
		const broker = server.connect(instance);

		broker.failClosesWith(failure);

		return broker;
	};
}
