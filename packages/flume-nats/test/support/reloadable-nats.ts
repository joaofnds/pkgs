import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { waitFor } from "@joaofnds/flume-tck";
import { connect, type NodeConnectionOptions } from "@nats-io/transport-node";

const run = promisify(execFile);

interface ServerOptions {
	readonly tls?: boolean;
	readonly websocket?: boolean;
	readonly maxPayload?: number;
}

export class ReloadableNats implements AsyncDisposable {
	private constructor(
		readonly url: string,
		private readonly id: string,
		private readonly directory: string,
		private readonly options: ServerOptions,
		readonly tls?: NodeConnectionOptions["tls"],
		readonly websocketUrl?: string,
	) {}

	static async start(options: ServerOptions = {}): Promise<ReloadableNats> {
		const { tls, websocket } = options;
		const { stdout: image } = await run(
			"docker",
			["compose", "images", "-q", "nats"],
			{ cwd: join(__dirname, "../..") },
		);
		const directory = await mkdtemp(join(tmpdir(), "flume-nats-acl-"));
		let id: string | undefined;
		try {
			if (tls)
				await run("openssl", [
					"req",
					"-x509",
					"-newkey",
					"rsa:2048",
					"-nodes",
					"-days",
					"1",
					"-subj",
					"/CN=localhost",
					"-addext",
					"subjectAltName=DNS:localhost,IP:127.0.0.1",
					"-keyout",
					join(directory, "key.pem"),
					"-out",
					join(directory, "cert.pem"),
				]);
			await ReloadableNats.configure(directory, [], options);
			const container = await run("docker", [
				"run",
				"--detach",
				"--rm",
				...(process.env.WORKSPACE_TEST_RUN
					? ["--label", `pkgs.test-run=${process.env.WORKSPACE_TEST_RUN}`]
					: []),
				"--publish",
				"127.0.0.1::4222",
				...(websocket ? ["--publish", "127.0.0.1::4224"] : []),
				"--volume",
				`${directory}:/test-config:ro`,
				image.trim(),
				"-c",
				"/test-config/nats.json",
			]);
			id = container.stdout.trim();
			const { stdout: address } = await run("docker", ["port", id, "4222/tcp"]);
			const ws = websocket
				? await run("docker", ["port", id, "4224/tcp"])
				: undefined;
			const server = new ReloadableNats(
				`nats://${address.trim()}`,
				id,
				directory,
				options,
				tls ? { caFile: join(directory, "cert.pem") } : undefined,
				ws ? `ws://${ws.stdout.trim()}` : undefined,
			);
			await waitFor(async () => {
				try {
					const ready = await connect({
						servers: server.url,
						tls: server.tls,
						user: "shared",
						pass: "test",
						timeout: 500,
					});
					await ready.close();
					return true;
				} catch {
					return false;
				}
			});
			return server;
		} catch (error) {
			try {
				if (id) await run("docker", ["rm", "--force", id]);
			} finally {
				await rm(directory, { recursive: true, force: true });
			}
			throw error;
		}
	}

	async deny(
		subject: string,
		operation: "subscribe" | "publish",
	): Promise<void> {
		await ReloadableNats.configure(
			this.directory,
			[subject],
			this.options,
			operation,
		);
		await run("docker", ["kill", "--signal=HUP", this.id]);
		await waitFor(async () => {
			const logs = await run("docker", ["logs", this.id]);
			return logs.stderr.includes("Reloaded server configuration");
		});
	}

	async [Symbol.asyncDispose](): Promise<void> {
		try {
			await run("docker", ["kill", "--signal=TERM", this.id]).catch(
				(error: { stderr?: string }) => {
					if (!/No such container|is not running/.test(error.stderr ?? ""))
						throw error;
				},
			);
		} finally {
			await rm(this.directory, { recursive: true, force: true });
		}
	}

	private static async configure(
		directory: string,
		deny: string[],
		{ tls, websocket, maxPayload }: ServerOptions,
		operation: "subscribe" | "publish" = "subscribe",
	): Promise<void> {
		const config = {
			port: 4222,
			...(websocket && { websocket: { port: 4224, no_tls: true } }),
			...(maxPayload && { max_payload: maxPayload }),
			...(tls && {
				tls: {
					cert_file: "/test-config/cert.pem",
					key_file: "/test-config/key.pem",
				},
			}),
			jetstream: { store_dir: "/tmp/jetstream" },
			authorization: {
				users: [
					{ user: "shared", password: "test" },
					{
						user: "runtime",
						password: "test",
						permissions: { [operation]: { deny } },
					},
				],
			},
		};
		await writeFile(join(directory, "nats.json"), JSON.stringify(config));
	}
}
