import { Clock, Flume, Retention } from "@joaofnds/flume";
import { RetryPolicy } from "@joaofnds/flume/adapter";

import { ContractFixture } from "../contract-fixture";

export function allowingAttempts(
	fixture: ContractFixture,
	maxAttempts: number,
	{
		retention,
		clock,
	}: { readonly retention?: Retention; readonly clock?: Clock } = {},
): Flume {
	const app = fixture.instance({ clock });

	app.topic(fixture.topic, { retention });
	app.on(fixture.subscription("charge"), fixture.handler(), {
		retry: new RetryPolicy({ maxAttempts }),
	});

	return app;
}
