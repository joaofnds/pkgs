import { FakeServer } from "../testing/fake-server";

export function chargeEntry(server: FakeServer): unknown {
	return server.subscriptionEntry({
		topic: "orders",
		namespace: "billing",
		name: "charge",
	});
}
