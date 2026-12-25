import { Subscription } from "@joaofnds/flume/adapter";
import { FakeServer } from "@joaofnds/flume/testing";

export function positionParts(
	server: FakeServer,
	subscription: Subscription,
): readonly string[] {
	const position = server.state.inspectPosition(subscription);
	const gone = position.kind === "absent" && position.lost.includes("messages");

	return [
		...(gone ? [] : ["position"]),
		...(server.state.parkedBy(subscription).length > 0 ? ["parking"] : []),
	];
}
