import { Retention } from "@joaofnds/flume";

import { ContractFixture } from "../contract-fixture";

export async function reconciled(
	fixture: ContractFixture,
	retention: Retention,
): Promise<void> {
	const reconciler = fixture.instance();

	reconciler.topic(fixture.topic, { retention });
	await reconciler.declare({ reconcile: true });
}
