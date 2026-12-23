import { reportFailure } from "./failure-report";
import { jetStreamFailover } from "./jetstream-failover";
import { LocalBrokerLab } from "./local-broker-lab";
import { provenance } from "./provenance";
import { redisFailover } from "./redis-failover";

async function run(): Promise<void> {
	const lab = await LocalBrokerLab.local();

	try {
		console.log("Disposable Compose project", lab.project);
		await lab.compose("up", "-d", "--wait", "--wait-timeout", "45");
		console.log("Fixture", JSON.stringify(await provenance(lab)));
		console.log("Redis", JSON.stringify(await redisFailover(lab)));
		console.log("JetStream", JSON.stringify(await jetStreamFailover(lab)));
	} finally {
		await lab.compose("down", "--volumes", "--timeout", "2");
	}
}

void run().catch(reportFailure);
