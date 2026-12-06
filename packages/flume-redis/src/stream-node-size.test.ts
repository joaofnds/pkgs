import { describe, expect, it } from "bun:test";
import { requireBoundedNodeSize } from "./stream-node-size";
import { UnsupportedNodeSizeError } from "./unsupported-node-size-error";

function settings(entries: string, bytes: string): Record<string, string> {
	return {
		"stream-node-max-entries": entries,
		"stream-node-max-bytes": bytes,
	};
}

describe(requireBoundedNodeSize, () => {
	it.each([
		["the defaults", "100", "4096"],
		["one entry a node", "1", "4096"],
		["as many entries a node as a chunk removes", "10000", "4096"],
		["one byte a node", "100", "1"],
	])("accepts %s", (_, entries, bytes) => {
		const check = () => requireBoundedNodeSize(settings(entries, bytes));

		expect(check).not.toThrow();
	});

	it.each([
		["no bound on entries", "0", "4096", "stream-node-max-entries", "0"],
		[
			"more entries a node than a chunk removes",
			"10001",
			"4096",
			"stream-node-max-entries",
			"10001",
		],
		["no bound on bytes", "100", "0", "stream-node-max-bytes", "0"],
		[
			"an entries setting that is not a number",
			"many",
			"4096",
			"stream-node-max-entries",
			"many",
		],
	])("refuses %s, naming the setting", (_, entries, bytes, setting, value) => {
		const check = () => requireBoundedNodeSize(settings(entries, bytes));

		expect(check).toThrow(
			expect.objectContaining({
				constructor: UnsupportedNodeSizeError,
				setting,
				value,
			}),
		);
	});

	it("refuses a reply that leaves out a setting", () => {
		const check = () =>
			requireBoundedNodeSize({ "stream-node-max-entries": "100" });

		expect(check).toThrow(
			expect.objectContaining({
				constructor: UnsupportedNodeSizeError,
				setting: "stream-node-max-bytes",
				value: undefined,
			}),
		);
	});
});
