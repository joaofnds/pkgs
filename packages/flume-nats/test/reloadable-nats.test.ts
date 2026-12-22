import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { SystemClock } from "@joaofnds/flume";
import { ConditionUnmetError } from "@joaofnds/flume-test-support";
import {
	connect,
	NatsConnection,
	PermissionViolationError,
} from "@nats-io/transport-node";
import { rejectionOf } from "./rejection-of";
import { ReloadableNats } from "./support/reloadable-nats";
import { UnlabelledContainerError } from "./support/unlabelled-container-error";

const systemClock = new SystemClock();

const run = promisify(execFile);

async function docker(...args: string[]): Promise<string> {
	const { stdout } = await run("docker", args, { timeout: 30_000 });
	return stdout.trim();
}

async function subscriptionOutcome(
	client: NatsConnection,
	subject: string,
): Promise<unknown> {
	const subscription = client.subscribe(subject);
	await client.flush();
	return subscription.isClosed() ? await subscription.closed : "open";
}

describe(ReloadableNats, () => {
	describe("deny", () => {
		let server: ReloadableNats;
		let runtime: NatsConnection;

		beforeEach(async () => {
			server = await ReloadableNats.start(systemClock);
			runtime = await connect({
				servers: server.url,
				user: ReloadableNats.runtimeUser,
				pass: ReloadableNats.runtimeUser,
			});
		});

		afterEach(async () => {
			await runtime.close();
			await server[Symbol.asyncDispose]();
		});

		it("refuses the runtime user the subject it denies and no other", async () => {
			await server.deny("orders.denied", "subscribe");

			const outcomes = [
				await subscriptionOutcome(runtime, "orders.denied"),
				await subscriptionOutcome(runtime, "orders.allowed"),
			];

			expect(outcomes).toEqual([expect.any(PermissionViolationError), "open"]);
		});

		it("rejects a second deny the server refuses to reload", async () => {
			await server.deny("orders.first", "subscribe");

			const refusal = await rejectionOf(
				server.deny("orders..invalid", "subscribe"),
			);

			expect(refusal).toBeInstanceOf(ConditionUnmetError);
		});
	});

	describe("asyncDispose", () => {
		it("removes its container and then its configuration", async () => {
			const server = await ReloadableNats.start(systemClock);
			const configuration = await docker(
				"inspect",
				"--format",
				"{{range .Mounts}}{{.Source}}{{end}}",
				server.container,
			);

			await server[Symbol.asyncDispose]();

			expect([
				await docker(
					"ps",
					"--all",
					"--quiet",
					"--filter",
					`id=${server.container}`,
				),
				existsSync(configuration),
			]).toEqual(["", false]);
		});
	});

	describe("when its container is gone before it disposes", () => {
		let scratch: string;

		beforeEach(async () => {
			scratch = await mkdtemp(join(tmpdir(), "reloadable-nats-test-"));
		});

		afterEach(async () => {
			await rm(scratch, { recursive: true, force: true });
		});

		it("rejects and keeps its configuration, since it never saw the container exit", async () => {
			const server = await ReloadableNats.start(systemClock, {
				...process.env,
				TMPDIR: scratch,
			});
			await docker("rm", "--force", server.container);

			const refusal = await rejectionOf(server[Symbol.asyncDispose]());

			expect([refusal, (await readdir(scratch)).length]).toEqual([
				expect.any(Error),
				1,
			]);
		});
	});

	describe("when docker refuses the container", () => {
		let scratch: string;

		beforeEach(async () => {
			scratch = await mkdtemp(join(tmpdir(), "reloadable-nats-test-"));
		});

		afterEach(async () => {
			await rm(scratch, { recursive: true, force: true });
		});

		it("removes the configuration it wrote", async () => {
			await rejectionOf(
				ReloadableNats.start(systemClock, {
					WORKSPACE_TEST_LABEL: "=invalid",
					TMPDIR: scratch,
				}),
			);

			expect(await readdir(scratch)).toEqual([]);
		});
	});

	describe("when the workspace test label is unset", () => {
		it("refuses to start a container", async () => {
			const refusal = await rejectionOf(ReloadableNats.start(systemClock, {}));

			expect(refusal).toBeInstanceOf(UnlabelledContainerError);
		});
	});
});
