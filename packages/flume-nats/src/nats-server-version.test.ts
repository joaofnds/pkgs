import { describe, expect, it } from "bun:test";
import { requireSupportedVersion } from "./nats-server-version";
import { UnsupportedNatsServerError } from "./unsupported-nats-server-error";

describe(requireSupportedVersion, () => {
	it.each(["2.12.3", "2.12.15", "2.14.0-RC.1", "3.0.0"])(
		"accepts %s",
		(version) => {
			expect(() => requireSupportedVersion({ version })).not.toThrow();
		},
	);

	it.each([
		{ why: "an older patch release", version: "2.12.2" },
		{ why: "an older minor release", version: "2.11.17" },
		{ why: "an older major release", version: "1.14.5" },
	])("refuses $why", ({ version }) => {
		expect(() => requireSupportedVersion({ version })).toThrow(
			expect.objectContaining({
				constructor: UnsupportedNatsServerError,
				version,
				problem: "older",
			}),
		);
	});

	it("refuses a version that is no release number", () => {
		expect(() => requireSupportedVersion({ version: "unstable" })).toThrow(
			expect.objectContaining({
				constructor: UnsupportedNatsServerError,
				version: "unstable",
				problem: "unreadable",
			}),
		);
	});

	describe("when a release can lose a stream that is created again", () => {
		it.each(["2.12.14", "2.14.4"])("refuses %s in a cluster", (version) => {
			expect(() =>
				requireSupportedVersion({ version, cluster: "orders" }),
			).toThrow(
				expect.objectContaining({
					constructor: UnsupportedNatsServerError,
					version,
					problem: "loses-streams",
				}),
			);
		});

		it.each(["2.12.14", "2.14.4"])(
			"accepts %s on a server alone, which catches up from no other",
			(version) => {
				expect(() => requireSupportedVersion({ version })).not.toThrow();
			},
		);

		it("accepts the release after it in a cluster", () => {
			expect(() =>
				requireSupportedVersion({ version: "2.12.15", cluster: "orders" }),
			).not.toThrow();
		});
	});
});
