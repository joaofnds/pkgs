import assert from "node:assert/strict";
import { readFileSync, writeSync } from "node:fs";
import { TopologyManifest } from "@joaofnds/flume";
import type { ReplayAttempt, ReplayOutcome } from "@joaofnds/flume/operator";
import { NatsTopology } from "@joaofnds/flume-nats";
import { NatsParkingTransport } from "@joaofnds/flume-nats/operator";
import { RedisStreamsBroker } from "@joaofnds/flume-redis";
import { type Deployment, openBroker } from "../benchmark/bench-topology";
import { OrderService } from "../examples/order-service";
import { reportFailure } from "./failure-report";

function crash(point: string) {
	writeSync(1, point);
	process.kill(process.pid, "SIGKILL");
}

// A fresh process takes outbox authority after the previous relay dies.
async function main() {
	const [directory, fault, fixedTime] = process.argv.slice(2);
	const clock =
		fixedTime === undefined
			? undefined
			: { now: () => Number(fixedTime), random: () => 0.5 };
	const host = new OrderService(directory, undefined, clock);
	if (fault === "order-committed") {
		host.placeOrder("17", new Date(42));
		crash(fault);
	}
	const deployment: Deployment = JSON.parse(readFileSync(0, "utf8"));
	await using cleanup = new AsyncDisposableStack();
	const transport = await (async () => {
		if (deployment.system === "nats") {
			return cleanup.use(
				await NatsParkingTransport.connect(
					new NatsTopology(
						new TopologyManifest(deployment.declaration),
						deployment.registration,
						deployment.profile,
					),
					deployment.runtime,
				),
			);
		}
		const broker = openBroker(deployment, 1);
		assert.ok(broker instanceof RedisStreamsBroker);
		cleanup.defer(() => broker.close());
		await broker.connect();
		return broker.parkingTransport();
	})();
	const count = await host.relay({
		sendLive(topic, attempt) {
			if (fault === "reserved") crash(fault);
			if (fault === "confirm") return transport.sendLive(topic, attempt);
			assert.ok(fault === "admitted" || fault === "lost-reply");
			const droppedReply: ReplayAttempt = {
				...attempt,
				submit: (send) =>
					attempt.submit(() => {
						const physical = send();
						return {
							retired: physical.retired,
							outcome: physical.outcome.then((result): ReplayOutcome => {
								assert.equal(
									result,
									"confirmed",
									"fault must follow native broker admission",
								);
								if (fault === "admitted") crash(fault);
								return "unknown";
							}),
						};
					}),
			};
			return transport.sendLive(topic, droppedReply);
		},
	});
	console.log(JSON.stringify({ count }));
}
void main().catch(reportFailure);
