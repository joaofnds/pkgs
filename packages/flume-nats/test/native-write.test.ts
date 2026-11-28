import { expect, it } from "bun:test";
import { ReloadableNats } from "./support/reloadable-nats";

it.each(["TCP", "TLS"])(
	"holds a timed-out publish until Node releases its corked %s write",
	async (mode) => {
		await using server =
			mode === "TLS" ? await ReloadableNats.start({ tls: true }) : undefined;
		const built = await Bun.build({
			entrypoints: [require.resolve("./support/node-write-fence.ts")],
			target: "node",
			format: "cjs",
			packages: "external",
		});
		expect(built.success).toBe(true);
		const source = await built.outputs[0].text();
		const child = Bun.spawn(["node", "-"], {
			timeout: 8000,
			env: {
				...process.env,
				FLUME_TEST_NATS_URL: server?.url,
				FLUME_TEST_CA_FILE: server?.tls?.caFile,
			},
			stdin: new Blob([source]),
			stdout: "pipe",
			stderr: "pipe",
		});
		const [status, stdout, stderr] = await Promise.all([
			child.exited,
			new Response(child.stdout).text(),
			new Response(child.stderr).text(),
		]);
		expect(status, stderr).toBe(0);
		expect(JSON.parse(stdout).retainedAtDeadline).toBeGreaterThanOrEqual(1024);
	},
);
