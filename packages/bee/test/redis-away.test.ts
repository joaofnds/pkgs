import { afterEach, beforeEach, describe, expect, it } from "bun:test";

import { BeeModule } from "../src";
import { BeeApp } from "./support/bee-app";
import { SendReceipt } from "./support/send-receipt";

describe(BeeModule, () => {
	describe("while Redis is away", () => {
		let app: BeeApp;

		beforeEach(async () => {
			app = await BeeApp.start([SendReceipt], {
				redisOptions: { host: "127.0.0.1", port: 1 },
			});
		});

		afterEach(async () => {
			await app.stop();
		});

		it.each(["queue", "worker"])("logs that a %s failed", async (part) => {
			const message = `the ${part} of order.placed failed`;

			await app.logger.untilError(message);

			expect(app.logger.errors).toContainEqual({
				message,
				cause: expect.objectContaining({ code: "ECONNREFUSED" }),
			});
		});
	});
});
