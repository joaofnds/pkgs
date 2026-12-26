import { describe, expect, it } from "bun:test";

import { ComposeProject } from "../src/compose-project";
import { rejectionOf } from "../src/rejection-of";

describe(ComposeProject, () => {
	describe("when its services can neither start nor be removed", () => {
		it("rejects with both failures", async () => {
			const rejection = await rejectionOf(
				ComposeProject.up({
					file: "/nonexistent/compose.yaml",
					name: "pkgs-test-nothing",
				}),
			);

			expect(rejection).toEqual(
				expect.objectContaining({
					suppressed: expect.objectContaining({
						cmd: expect.stringContaining("up"),
					}),
					error: expect.objectContaining({
						cmd: expect.stringContaining("down"),
					}),
				}),
			);
		});
	});
});
