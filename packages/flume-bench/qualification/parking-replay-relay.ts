import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { TopologyManifest } from "@joaofnds/flume";
import { ParkingOperator, ReplayIntentStore } from "@joaofnds/flume/operator";
import { NatsTopology } from "@joaofnds/flume-nats";
import { NatsParkingTransport } from "@joaofnds/flume-nats/operator";
import { RedisStreamsBroker } from "@joaofnds/flume-redis";
import { type Deployment, openBroker } from "../benchmark/bench-topology";
import { orders } from "../examples/order-service";
import { reportFailure } from "./failure-report";
export async function openOperator(
	deployment: Deployment,
	directory: string,
	cleanup: AsyncDisposableStack,
) {
	const manifest = new TopologyManifest(deployment.declaration);
	const transport = await (async () => {
		if (deployment.system === "nats")
			return cleanup.use(
				await NatsParkingTransport.connect(
					new NatsTopology(
						manifest,
						deployment.registration,
						deployment.profile,
					),
					deployment.runtime,
				),
			);
		const broker = openBroker(deployment, 1);
		assert.ok(broker instanceof RedisStreamsBroker);
		cleanup.defer(() => broker.close());
		await broker.connect();
		return broker.parkingTransport();
	})();
	const store = ReplayIntentStore.open(directory, {
		maxAttempts: 3,
		attemptDeadlineMs: 8000,
		retryDelay: { initialMs: 5, maximumMs: 5 },
	});
	return {
		operator: new ParkingOperator(transport, store),
		store,
		transport,
		parking: manifest.member(orders, { name: "ship" }).parking,
	};
}
async function run() {
	await using cleanup = new AsyncDisposableStack();
	const { deployment, directory, id } = JSON.parse(readFileSync(0, "utf8"));
	const { operator, parking } = await openOperator(
		deployment,
		directory,
		cleanup,
	);
	process.stdout.write(String(await operator.relay(parking, id)));
}
if (require.main === module) void run().catch(reportFailure);
