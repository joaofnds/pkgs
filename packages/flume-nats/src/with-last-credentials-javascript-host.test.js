import { describe, expect, it } from "bun:test";

import { GuardedBrokerProbe } from "./guarded-broker-probe";
import { RecordingBrokerProbe } from "./test-support/recording-broker-probe";
import { withLastCredentials } from "./with-last-credentials";

describe(withLastCredentials, () => {
	describe("under a JavaScript host", () => {
		it("gives the null of an authenticator that has no credentials", () => {
			const authenticate = withLastCredentials(
				() => null,
				new GuardedBrokerProbe(new RecordingBrokerProbe()),
			);

			expect(authenticate()).toBeNull();
		});
	});
});
