import { describe, expect, it } from "bun:test";

import { TopologyLostError } from "@joaofnds/flume";
import { rejectionOf } from "@joaofnds/flume-test-support";
import { FakeClock, FakeRandom } from "@joaofnds/flume/testing";
import { JetStreamApiCodes } from "@nats-io/jetstream";

import { AnsweredRequests } from "./answered-requests";
import { FIRST_RESEND_DELAY_MS } from "./jetstream-answers";
import { apiError } from "./test-support/api-error";
import { FailingRequests } from "./test-support/failing-requests";
import { sentAgainAfter } from "./test-support/sent-again-after";

const CLUSTERED = { info: { cluster: "orders" } };
const ALONE = { info: {} };

describe(AnsweredRequests, () => {
	describe("untilFound", () => {
		const firstDelayMs = FIRST_RESEND_DELAY_MS * 1.5;

		it("resolves with the answer", async () => {
			const requests = new AnsweredRequests(() => CLUSTERED, {
				clock: new FakeClock(),
				random: new FakeRandom(0.5),
			});

			expect(await requests.untilFound(async () => "answer")).toBe("answer");
		});

		describe("when a server of a cluster denies what exists", () => {
			it.each([
				{ denied: "stream", code: JetStreamApiCodes.StreamNotFound },
				{ denied: "consumer", code: JetStreamApiCodes.ConsumerNotFound },
			])("asks for the $denied again", async ({ code }) => {
				const clock = new FakeClock();
				const denied = new FailingRequests({
					clock,
					failure: apiError(code),
					failures: 1,
				});
				const requests = new AnsweredRequests(() => CLUSTERED, {
					clock,
					random: new FakeRandom(0.5),
				});

				const answer = requests.untilFound(denied.send);
				await sentAgainAfter(firstDelayMs, clock);

				expect({
					answer: await answer,
					sentAfterMs: denied.sentAfterMs,
				}).toEqual({
					answer: "answer",
					sentAfterMs: [0, firstDelayMs],
				});
			});

			it("rejects with the denial once it has asked for five seconds", async () => {
				const clock = new FakeClock();
				const failure = apiError(JetStreamApiCodes.StreamNotFound);
				const denied = new FailingRequests({ clock, failure, takesMs: 2_495 });
				const requests = new AnsweredRequests(() => CLUSTERED, {
					clock,
					random: new FakeRandom(0.5),
				});

				const rejection = rejectionOf(requests.untilFound(denied.send));
				await sentAgainAfter(firstDelayMs, clock);

				expect({
					rejection: await rejection,
					sentAfterMs: denied.sentAfterMs,
				}).toEqual({
					rejection: failure,
					sentAfterMs: [0, 2_495 + firstDelayMs],
				});
			});
		});

		describe("when a server that stands alone denies what existed", () => {
			it("rejects with the denial at once", async () => {
				const clock = new FakeClock();
				const failure = apiError(JetStreamApiCodes.StreamNotFound);
				const denied = new FailingRequests({ clock, failure });
				const requests = new AnsweredRequests(() => ALONE, {
					clock,
					random: new FakeRandom(0.5),
				});

				const rejection = await rejectionOf(requests.untilFound(denied.send));

				expect({ rejection, sentAfterMs: denied.sentAfterMs }).toEqual({
					rejection: failure,
					sentAfterMs: [0],
				});
			});
		});
	});

	describe("ensureExists", () => {
		const requests = new AnsweredRequests(() => ALONE, {
			clock: new FakeClock(),
			random: new FakeRandom(0.5),
		});

		it("resolves with what it creates", async () => {
			const ensured = await requests.ensureExists({
				create: async () => "created",
				read: async () => "read",
				lost: ["messages"],
			});

			expect(ensured).toBe("created");
		});

		it.each([
			{ held: "stream", code: 10058 },
			{ held: "consumer", code: 10148 },
		])(
			"resolves with the $held another writer created with other settings",
			async ({ code }) => {
				const ensured = await requests.ensureExists({
					create: () => Promise.reject(apiError(code)),
					read: async () => "read",
					lost: ["messages"],
				});

				expect(ensured).toBe("read");
			},
		);

		describe("when what it needs is gone", () => {
			const gone = apiError(JetStreamApiCodes.StreamNotFound);

			it("rejects naming the loss as the stream of a consumer it creates is missing", async () => {
				const rejection = await rejectionOf(
					requests.ensureExists({
						create: () => Promise.reject(gone),
						read: async () => "read",
						lost: ["messages"],
					}),
				);

				expect(rejection).toEqual(
					expect.objectContaining({
						constructor: TopologyLostError,
						lost: ["messages"],
						cause: gone,
					}),
				);
			});

			it("rejects naming the loss as what another writer created is missing by the time it is read", async () => {
				const rejection = await rejectionOf(
					requests.ensureExists({
						create: () => Promise.reject(apiError(10058)),
						read: () => Promise.reject(gone),
						lost: ["parking"],
					}),
				);

				expect(rejection).toEqual(
					expect.objectContaining({
						constructor: TopologyLostError,
						lost: ["parking"],
						cause: gone,
					}),
				);
			});
		});

		describe("when the server refuses the create for another reason", () => {
			it("rejects with the refusal", async () => {
				const refusal = apiError(10023);

				const rejection = await rejectionOf(
					requests.ensureExists({
						create: () => Promise.reject(refusal),
						read: async () => "read",
						lost: ["messages"],
					}),
				);

				expect(rejection).toBe(refusal);
			});
		});
	});
});
