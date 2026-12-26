import { Subscription } from "@joaofnds/flume/adapter";
import { FakeBroker } from "@joaofnds/flume/testing";

import { route } from "./route";

export function deliverPublished(
	broker: FakeBroker,
	options: {
		readonly sub?: Subscription;
		readonly from?: string;
		readonly index?: number;
	} = {},
) {
	const sub = options.sub ?? route();
	const published = broker.publishedTo(options.from ?? sub.topic)[
		options.index ?? 0
	];

	return broker.deliverFresh(sub, {
		id: `record-${options.index ?? 0}`,
		body: published.body,
	});
}
