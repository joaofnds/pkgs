import { beforeEach, describe, expect, it } from "bun:test";
import { runInNewContext } from "node:vm";

import { observedFailure, rejectionOf } from "@joaofnds/flume-test-support";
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
				observedFailure(secret.failure),
			]);
		});

		describe("when it gave none before", () => {
			it("throws the failure", () => {
				secret.lose();

				expect(() => authenticate()).toThrow(secret.failure);
			});
		});
	});

	describe("when the authenticator answers with a promise", () => {
		beforeEach(() => {
			authenticate = withLastCredentials(
				async () => ({ auth_token: secret.read() }),
				new GuardedBrokerProbe(probe),
			);
		});

		it("gives what the promise resolves to each time", async () => {
			await authenticate();
			secret.rotate("second");

			expect(await authenticate()).toEqual({ auth_token: "second" });
		});

		it("hands the authenticator the signal that abandons the attempt", async () => {
			const attempt = new AbortController();
			const abandoned = withLastCredentials(
				async (_, signal) => ({ auth_token: String(signal?.reason) }),
				new GuardedBrokerProbe(probe),
			);
			attempt.abort("the server hung up");

			expect(await abandoned("n-1", attempt.signal)).toEqual({
				auth_token: "the server hung up",
			});
		});

		describe("when the promise rejects", () => {
			it("gives the credentials it gave last", async () => {
				await authenticate();
				secret.lose();

				expect(await authenticate()).toEqual({ auth_token: "first" });
			});

			it("gives them too when the promise comes from another realm", async () => {
				const authenticateElsewhere = withLastCredentials(
					() =>
						runInNewContext("(async () => ({ auth_token: secret.read() }))()", {
							secret,
						}),
					new GuardedBrokerProbe(probe),
				);
				await authenticateElsewhere();
				secret.lose();

				expect(await authenticateElsewhere()).toEqual({ auth_token: "first" });
			});

			it("reports the failure to the broker probe", async () => {
				await authenticate();
				secret.lose();

				await authenticate();

				expect(probe.authenticatorFailures).toEqual([
					observedFailure(secret.failure),
				]);
			});

			describe("when it gave none before", () => {
				it("rejects with the failure", async () => {
					secret.lose();

					expect(await rejectionOf(Promise.resolve(authenticate()))).toBe(
						secret.failure,
					);
				});
			});
		});
	});
});
