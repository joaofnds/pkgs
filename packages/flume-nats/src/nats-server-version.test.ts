import { describe, expect, it } from "bun:test";
import { requireSupportedVersion } from "./nats-server-version";
import { UnsupportedNatsServerError } from "./unsupported-nats-server-error";

describe(requireSupportedVersion, () => {
	it.each(["2.11.0", "2.11.0-RC.1", "2.15.3", "3.0.0"])(
		"accepts %s",
		(version) => {
			expect(() => requireSupportedVersion(version)).not.toThrow();
		},
	);

	it.each([
		{ why: "an older minor release", version: "2.10.29" },
		{ why: "an older major release", version: "1.12.0" },
		{ why: "a version that is no release number", version: "unstable" },
	])("refuses $why, naming it", ({ version }) => {
		expect(() => requireSupportedVersion(version)).toThrow(
			expect.objectContaining({
				constructor: UnsupportedNatsServerError,
				version,
				required: "2.11",
			}),
		);
	});
});
