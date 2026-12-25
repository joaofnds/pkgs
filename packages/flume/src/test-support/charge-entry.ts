import { FakeServer } from "../testing/fake-server";

export function chargeEntry(server: FakeServer): unknown {
	return server.state.subscriptionEntry({
		topic: "orders",
		namespace: "billing",
		name: "charge",
	});
}
