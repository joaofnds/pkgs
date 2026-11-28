import { expect, test } from "bun:test";
import { join } from "node:path";

const childScript = Bun.build({
	entrypoints: [join(__dirname, "support/reconnect-timer-child.ts")],
	target: "node",
	format: "cjs",
	packages: "external",
}).then((bundle) => bundle.outputs[0].text());

for (const policy of ["inherited", "callback"]) {
	for (const host of ["db.local", "127.0.0.1"])
		test.each(["first-error", "eager-event", "failed-dial-error", "armed"])(
			`retires the ${policy} native reconnect to ${host} at %s before releasing the handle`,
			async (closeAt) => {
				const child = Bun.spawn(
					["node", "-e", await childScript, policy, closeAt, host],
					{ stdout: "pipe", stderr: "pipe", timeout: 5000 },
				);
				const [out, err, code] = await Promise.all([
					child.stdout.text(),
					child.stderr.text(),
					child.exited,
				]);
				expect(code, err).toBe(0);
				expect(JSON.parse(out)).toMatchObject({
					policy,
					closeAt,
					timersAfter: 0,
				});
			},
		);
}
