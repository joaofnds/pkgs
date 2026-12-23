import { beforeEach, describe, expect, it } from "bun:test";
import { observedFailure } from "@joaofnds/flume-test-support";
import {
	Authenticator,
	usernamePasswordAuthenticator,
} from "@nats-io/transport-node";
import { GuardedBrokerProbe } from "./guarded-broker-probe";
import { FakeSecret } from "./test-support/fake-secret";
import { RecordingBrokerProbe } from "./test-support/recording-broker-probe";
import { withLastCredentials } from "./with-last-credentials";

describe(withLastCredentials, () => {
	let secret: FakeSecret;
	let probe: RecordingBrokerProbe;
	let authenticate: Authenticator;

	beforeEach(() => {
		secret = new FakeSecret("first");
		probe = new RecordingBrokerProbe();
		authenticate = withLastCredentials(
			usernamePasswordAuthenticator("billing", () => secret.read()),
			new GuardedBrokerProbe(probe),
		);
	});

	it("gives what the authenticator gives each time", () => {
		authenticate();
		secret.rotate("second");

		expect(authenticate()).toEqual({ user: "billing", pass: "second" });
	});

	it("hands the authenticator the server's nonce", () => {
		const sign = withLastCredentials(
			(nonce) => ({ nkey: "key", sig: `signed ${nonce}` }),
			new GuardedBrokerProbe(probe),
		);

		expect(sign("n-1")).toEqual({ nkey: "key", sig: "signed n-1" });
	});

	describe("when the authenticator throws", () => {
		it("gives the credentials it gave last", () => {
			authenticate();
			secret.lose();

			expect(authenticate()).toEqual({ user: "billing", pass: "first" });
		});

		it("reports the failure to the broker probe", () => {
			authenticate();
			secret.lose();

			authenticate();

			expect(probe.authenticatorFailures).toEqual([
				observedFailure({
					name: "Error",
					message: "the secret cannot be read",
				}),
			]);
		});

		describe("when it gave none before", () => {
			it("throws the failure", () => {
				secret.lose();

				expect(() => authenticate()).toThrow("the secret cannot be read");
			});
		});
	});
});
