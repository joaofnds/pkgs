import { arch, platform, release } from "node:os";
import { filesUnder, hashFiles } from "./hash-files";
import { LocalBrokerLab } from "./local-broker-lab";
import { packageManifest, packageRoot } from "./package-root";

export async function provenance(lab: LocalBrokerLab) {
	return {
		fixtureSHA256: hashFiles("qualification", filesUnder("qualification")),
		platform: [platform(), arch(), release()],
		runtime: {
			bun: process.versions.bun,
			peers: natsPackageVersions(),
			redisCli: await lab.compose(
				"exec",
				"-T",
				"primary",
				"redis-cli",
				"--version",
			),
		},
		docker: await lab.docker("version", "--format", "{{.Server.Version}}"),
		images: await imagesOf(lab),
	};
}

function natsPackageVersions(): Record<string, string> {
	const transport = packageRoot("@nats-io/transport-node");
	const manifests = [
		packageRoot("@nats-io/jetstream"),
		transport,
		packageRoot("@nats-io/nats-core", { from: transport }),
	].map(packageManifest);

	return Object.fromEntries(
		manifests.map(({ name, version }) => [name, version]),
	);
}

async function imagesOf(lab: LocalBrokerLab): Promise<string[]> {
	const containers = (await lab.compose("ps", "-q")).split("\n");
	const images = await lab.docker(
		"inspect",
		"--format",
		"{{.Name}} {{.Config.Image}} {{.Image}}",
		...containers,
	);

	return images.split("\n");
}
