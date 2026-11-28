import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { waitFor } from "@joaofnds/flume-tck";
import { connect } from "@nats-io/transport-node";

const run = promisify(execFile);

export class ReloadableNats implements AsyncDisposable {
	private constructor(
		readonly url: string,
		private readonly id: string,
		private readonly directory: string,
	) {}

	static async start(): Promise<ReloadableNats> {
		const { stdout: image } = await run(
			"docker",
			["compose", "images", "-q", "nats"],
			{ cwd: join(__dirname, "../..") },
		);
		const directory = await mkdtemp(join(tmpdir(), "flume-nats-acl-"));
		let id: string | undefined;
		try {
			await ReloadableNats.configure(directory, []);
			const container = await run("docker", [
				"run",
				"--detach",
				"--rm",
				"--publish",
				"127.0.0.1::4222",
				"--volume",
				`${directory}:/test-config:ro`,
				image.trim(),
				"-c",
				"/test-config/nats.json",
			]);
			id = container.stdout.trim();
			const { stdout: address } = await run("docker", ["port", id, "4222/tcp"]);
			const server = new ReloadableNats(
				`nats://${address.trim()}`,
				id,
				directory,
			);
			await waitFor(async () => {
				try {
					const ready = await connect({
						servers: server.url,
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

	async denySubscription(subject: string): Promise<void> {
		await ReloadableNats.configure(this.directory, [subject]);
		await run("docker", ["kill", "--signal=HUP", this.id]);
		await waitFor(async () => {
			const logs = await run("docker", ["logs", this.id]);
			return logs.stderr.includes("Reloaded server configuration");
		});
	}

	async [Symbol.asyncDispose](): Promise<void> {
		try {
			await run("docker", ["rm", "--force", this.id]);
		} finally {
			await rm(this.directory, { recursive: true, force: true });
		}
	}

	private static async configure(
		directory: string,
		deny: string[],
	): Promise<void> {
		const config = {
			port: 4222,
			jetstream: { store_dir: "/tmp/jetstream" },
			authorization: {
				users: [
					{ user: "shared", password: "test" },
					{
						user: "runtime",
						password: "test",
						permissions: { subscribe: { deny } },
					},
				],
			},
		};
		await writeFile(join(directory, "nats.json"), JSON.stringify(config));
	}
}
