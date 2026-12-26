import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { SystemClock } from "@joaofnds/flume";
import { ConditionUnmetError, rejectionOf } from "@joaofnds/flume-test-support";
import {
	connect,
	NatsConnection,
	PermissionViolationError,
} from "@nats-io/transport-node";

import { docker } from "./support/docker";
import { ReloadableNats } from "./support/reloadable-nats";
import { subscriptionOutcome } from "./support/subscription-outcome";
import { UnlabelledContainerError } from "./support/unlabelled-container-error";

const systemClock = new SystemClock();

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
		it("removes its container and its configuration", async () => {
			const server = await ReloadableNats.start(systemClock);
			const inspected = await docker(
				"inspect",
				"--format",
				"{{range .Mounts}}{{.Source}}{{end}}",
				server.container,
			);

			await server[Symbol.asyncDispose]();

			const left = await docker(
				"ps",
				"--all",
				"--quiet",
				"--filter",
				`id=${server.container}`,
			);

			expect({
				container: left.stdout,
				configured: existsSync(inspected.stdout),
			}).toEqual({ container: "", configured: false });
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

			const entries = await readdir(scratch);
			expect([refusal, entries.length]).toEqual([expect.any(Error), 1]);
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
