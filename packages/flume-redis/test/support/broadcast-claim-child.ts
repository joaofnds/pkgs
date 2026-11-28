import { createInterface } from "node:readline";
import { RetryPolicy, Subscription, TopologyManifest } from "@joaofnds/flume";
import { RedisStreamsBroker } from "../../src/index";

async function main() {
	const lines = createInterface({ input: process.stdin })[
		Symbol.asyncIterator
	]();
	const config = await lines.next();
	if (config.done) throw new Error("missing configuration");
	const { definition, options } = JSON.parse(config.value);
	const manifest = new TopologyManifest(definition);
	const member = manifest.topics[0].subscriptions[0];
	const broker = new RedisStreamsBroker({ ...options, manifest });
	const release = Promise.withResolvers<void>();
	try {
		await broker.connect();
		console.log("ready");
		await lines.next();
		try {
			await broker.consume(
				new Subscription({
					...member,
					retry: new RetryPolicy({ maxAttempts: member.maxAttempts }),
					handler: { async handle() {} },
				}),
				async (message) => {
					console.log(`received ${message.deliveryCount}`);
					await release.promise;
				},
			);
			console.log("admitted");
		} catch (error) {
			if (!(
				error instanceof Error &&
				"reason" in error &&
				error.reason === "refused"
			))
				throw error;
			console.log("refused");
		}
		await lines.next();
	} finally {
		release.resolve();
		await broker.close();
	}
}
main().catch((error) => {
	console.error(error instanceof Error ? error.name : "failure");
	process.exitCode = 1;
});
