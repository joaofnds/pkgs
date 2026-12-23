import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { arch, platform, release } from "node:os";
import { reportFailure } from "./failure-report";
import { jetStreamFailover } from "./jetstream-failover";
import { LocalBrokerLab } from "./local-broker-lab";
import { packageManifest, packageRoot } from "./package-root";
import { redisFailover } from "./redis-failover";

async function provenance(lab: LocalBrokerLab) {
	const hash = createHash("sha256");

	for (const file of [
		"compose.yaml",
		"nats.conf",
		"broker-failover.ts",
		"local-broker-lab.ts",
		"jetstream-failover.ts",
		"redis-failover.ts",
	]) {
		hash.update(await readFile(`qualification/${file}`));
	}
	const transport = packageRoot("@nats-io/transport-node");
	const peers = Object.fromEntries(
		[
			packageRoot("@nats-io/jetstream"),
			transport,
			packageRoot("@nats-io/nats-core", { from: transport }),
		].map((root) => {
			const { name, version } = packageManifest(root);
			return [name, version];
		}),
	);
	const containers = (await lab.compose("ps", "-q")).split("\n");

	return {
		fixtureSHA256: hash.digest("hex"),
		platform: [platform(), arch(), release()],
		runtime: {
			bun: process.versions.bun,
			peers,
			redisCli: await lab.compose(
				"exec",
				"-T",
				"primary",
				"redis-cli",
				"--version",
			),
		},
		docker: await lab.docker("version", "--format", "{{.Server.Version}}"),
		images: (
			await lab.docker(
				"inspect",
				"--format",
				"{{.Name}} {{.Config.Image}} {{.Image}}",
				...containers,
			)
		).split("\n"),
	};
}

async function run() {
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
