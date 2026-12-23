import { qualifiedStorage } from "./broker-storage";
import { copyCosts } from "./copy-costs";
import { coreCosts } from "./core-costs";
import { reportFailure } from "./failure-report";
import { interruption } from "./interruption";
import { natsCosts } from "./nats-costs";
import { redisCosts } from "./redis-costs";
import { environment } from "./workload-environment";

async function run(): Promise<void> {
	const interrupted = interruption();
	const storage = await qualifiedStorage();
	const cpu = await copyCosts();
	const core = await coreCosts();
	const redis = await redisCosts();
	const nats = await natsCosts(interrupted);

	console.log(
		JSON.stringify({
			type: "avoidable-costs",
			units: { timed: "us per operation", cpu: "ns per operation" },
			identity: { ...environment(), profile: "replicated", storage },
			cpu,
			timed: { core, redis, nats },
		}),
	);
}

void run().catch(reportFailure);
