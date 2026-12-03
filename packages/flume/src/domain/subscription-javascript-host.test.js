import { describe, expect, it } from "bun:test";
import {
	DeliveryMode,
	InvalidFlumeConfigurationError,
	RetryPolicy,
	Subscription,
	Topic,
} from "../index";
import { RecordingHandler } from "../testing/recording-handler";

describe("Subscription under a JavaScript host", () => {
	it("refuses a backoff hook that is not a function", () => {
		const construct = () =>
			new Subscription({
				topic: new Topic("t"),
				name: "n",
				handler: new RecordingHandler(),
				retry: new RetryPolicy({ maxAttempts: 1 }),
				delivery: DeliveryMode.Competing,
				backoff: 10,
			});

		expect(construct).toThrow(InvalidFlumeConfigurationError);
	});
});
