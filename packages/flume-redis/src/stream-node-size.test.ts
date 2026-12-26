import { describe, expect, it } from "bun:test";

import { requireBoundedNodeSize } from "./stream-node-size";
import { nodeSizeSettings } from "./test-support/node-size-settings";
import { UnsupportedNodeSizeError } from "./unsupported-node-size-error";

describe(requireBoundedNodeSize, () => {
	it.each([
		{ node: "the defaults", entries: "100", bytes: "4096" },
		{ node: "one entry a node", entries: "1", bytes: "4096" },
		{
			node: "as many entries a node as a chunk removes",
			entries: "10000",
			bytes: "4096",
		},
		{ node: "one byte a node", entries: "100", bytes: "1" },
	])("accepts $node", ({ entries, bytes }) => {
		expect(() =>
			requireBoundedNodeSize(nodeSizeSettings({ entries, bytes })),
		).not.toThrow();
	});

	describe("when a node may grow past what a trim removes", () => {
		it.each([
			{
				node: "no bound on entries",
				entries: "0",
				bytes: "4096",
				setting: "stream-node-max-entries",
				value: "0",
			},
			{
				node: "more entries a node than a chunk removes",
				entries: "10001",
				bytes: "4096",
				setting: "stream-node-max-entries",
				value: "10001",
			},
			{
				node: "no bound on bytes",
				entries: "100",
				bytes: "0",
				setting: "stream-node-max-bytes",
				value: "0",
			},
			{
				node: "an entries setting that is not a number",
				entries: "many",
				bytes: "4096",
				setting: "stream-node-max-entries",
				value: "many",
			},
		])(
			"refuses $node, naming the setting",
			({ entries, bytes, setting, value }) => {
				expect(() =>
					requireBoundedNodeSize(nodeSizeSettings({ entries, bytes })),
				).toThrow(
					expect.objectContaining({
						constructor: UnsupportedNodeSizeError,
						setting,
						value,
					}),
				);
			},
		);
	});

	describe("when the reply leaves out a setting", () => {
		it("refuses it", () => {
			expect(() =>
				requireBoundedNodeSize({ "stream-node-max-entries": "100" }),
			).toThrow(
				expect.objectContaining({
					constructor: UnsupportedNodeSizeError,
					setting: "stream-node-max-bytes",
					value: undefined,
				}),
			);
		});
	});
});
