import { cp, mkdir, readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

async function buildDriver() {
	const coreLib = dirname(require.resolve("@nats-io/nats-core/internal"));
	const built = await Bun.build({
		entrypoints: ["driver/connector.ts"],
		target: "node",
		format: "cjs",
		outdir: "dist",
		naming: "nats-driver.cjs",
		external: ["@joaofnds/flume"],
		plugins: [
			{
				name: "isolated NATS protocol",
				setup(build) {
					// The pinned SDK waits for PONG or a timer after CONNECT, even
					// if the peer has already closed. Make socket closure a third
					// end to that handshake in our copy, including during shutdown.
					build.onLoad({ filter: /[/\\]protocol\.js$/ }, async ({ path }) => {
						if (path !== join(coreLib, "protocol.js")) return;
						const source = await readFile(path, "utf8");
						const wait = "await Promise.race([this.raceTimer, pong]);";
						if (source.split(wait).length !== 2)
							throw new Error("unexpected NATS 3.4.0 protocol handshake");
						return {
							contents: source.replace(
								wait,
								`await Promise.race([this.raceTimer, pong, this.transport.closed().then(err => {
                            throw err || new errors_1.errors.ConnectionError("connection closed during handshake");
                        })]);`,
							),
							loader: "js",
						};
					});
					// Public SDK errors keep their identity across the isolated transport
					// factory, JetStream's public client, and an application's own SDK.
					build.onResolve({ filter: /^\.\/errors$/ }, (args) =>
						args.resolveDir === coreLib
							? { path: "@nats-io/nats-core/internal", external: true }
							: undefined,
					);
				},
			},
		],
	});
	if (!built.success)
		throw new AggregateError(built.logs, "NATS driver build failed");
	const resolve = createRequire(require.resolve("@nats-io/transport-node"));
	const nkeys = createRequire(resolve.resolve("@nats-io/nkeys"));
	const dependencies = {
		"nats-core": join(coreLib, ".."),
		"transport-node": dirname(require.resolve("@nats-io/transport-node")),
		nkeys: join(dirname(resolve.resolve("@nats-io/nkeys")), ".."),
		nuid: join(dirname(resolve.resolve("@nats-io/nuid")), ".."),
		tweetnacl: dirname(nkeys.resolve("tweetnacl")),
	};
	await mkdir("dist/licenses", { recursive: true });
	for (const [name, directory] of Object.entries(dependencies))
		await cp(join(directory, "LICENSE"), `dist/licenses/${name}.txt`);
}
void buildDriver();
