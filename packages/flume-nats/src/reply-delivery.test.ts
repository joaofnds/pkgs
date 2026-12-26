import { describe, expect, it } from "bun:test";

import { rejectionOf } from "@joaofnds/flume-test-support";
import { SettlementUnconfirmedError } from "@joaofnds/flume/adapter";
import {
	NoRespondersError,
	RequestError,
	TimeoutError,
} from "@nats-io/transport-node";

import { NotAJetStreamDeliveryError } from "./not-a-jetstream-delivery-error";
import { ReplyDelivery, settlesDeliveryOf } from "./reply-delivery";
import { SpyRequests } from "./test-support/spy-requests";
import { StubReply } from "./test-support/stub-reply";

const ACK_SUBJECT =
	"$JS.ACK.flume__orders__redrive.shipping__label_print.3.42.7.1700000000123456789.0";
const DOMAIN_ACK_SUBJECT =
	"$JS.ACK.hub.ACCOUNTHASH.flume__orders__redrive.shipping__label_print.3.42.7.1700000000123456789.0.token";

describe(ReplyDelivery, () => {
	it("reads its stream position, attempt and store time from the server's acknowledgement subject", () => {
		const delivery = new ReplyDelivery(
			new StubReply(ACK_SUBJECT),
			new SpyRequests(),
		);

		expect({
			seq: delivery.seq,
			deliveryCount: delivery.info.deliveryCount,
			timestampNanos: delivery.timestampNanos,
		}).toEqual({
			seq: 42,
			deliveryCount: 3,
			timestampNanos: 1700000000123456789n,
		});
	});

	it("reads them from an acknowledgement subject that names a domain and an account", () => {
		const delivery = new ReplyDelivery(
			new StubReply(DOMAIN_ACK_SUBJECT),
			new SpyRequests(),
		);

		expect({
			seq: delivery.seq,
			deliveryCount: delivery.info.deliveryCount,
			timestampNanos: delivery.timestampNanos,
		}).toEqual({
			seq: 42,
			deliveryCount: 3,
			timestampNanos: 1700000000123456789n,
		});
	});

	it.each([
		{
			settlement: "an acknowledgement",
			settle: (delivery: ReplyDelivery) => delivery.acknowledge(),
			payload: "+ACK",
		},
		{
			settlement: "an extension",
			settle: (delivery: ReplyDelivery) => delivery.extend(),
			payload: "+WPI",
		},
		{
			settlement: "a hand-back",
			settle: (delivery: ReplyDelivery) => delivery.handBack(0),
			payload: "-NAK",
		},
		{
			settlement: "a hand-back after a delay",
			settle: (delivery: ReplyDelivery) => delivery.handBack(1_500),
			payload: '-NAK {"delay":1500000000}',
		},
	])(
		"asks the server to confirm $settlement within a second",
		async ({ settle, payload }) => {
			const requests = new SpyRequests();

			await settle(new ReplyDelivery(new StubReply(ACK_SUBJECT), requests));

			expect(requests.sent).toEqual([
				{ subject: ACK_SUBJECT, payload, timeout: 1_000 },
			]);
		},
	);

	describe("when its reply is not an acknowledgement subject", () => {
		it.each([
			undefined,
			"_INBOX.abc",
			"$JS.ACK.too.short",
			"$JS.API.flume__orders.shipping.3.42.7.1700000000123456789.0",
			"$JS.ACK.flume__orders.shipping.often.42.7.1700000000123456789.0",
			"$JS.ACK.flume__orders.shipping.3.first.7.1700000000123456789.0",
			"$JS.ACK.flume__orders.shipping.3.42.7.yesterday.0",
		])("refuses the reply %p", (reply) => {
			expect(
				() => new ReplyDelivery(new StubReply(reply), new SpyRequests()),
			).toThrow(NotAJetStreamDeliveryError);
		});
	});

	describe("when the server confirms no settlement", () => {
		it.each([
			{ unanswered: "a timeout", failure: new TimeoutError() },
			{
				unanswered: "no leader to take it",
				failure: new RequestError("no responders", {
					cause: new NoRespondersError(ACK_SUBJECT),
				}),
			},
		])("fails one that met $unanswered as unconfirmed", async ({ failure }) => {
			const delivery = new ReplyDelivery(
				new StubReply(ACK_SUBJECT),
				new SpyRequests(() => Promise.reject(failure)),
			);

			expect(await rejectionOf(delivery.handBack(0))).toEqual(
				expect.objectContaining({
					constructor: SettlementUnconfirmedError,
					cause: failure,
				}),
			);
		});
	});

	describe("when the server denies a settlement", () => {
		it("fails it with the denial", async () => {
			const denial = new RequestError("denied");
			const delivery = new ReplyDelivery(
				new StubReply(ACK_SUBJECT),
				new SpyRequests(() => Promise.reject(denial)),
			);

			expect(await rejectionOf(delivery.acknowledge())).toBe(denial);
		});
	});
});

describe(settlesDeliveryOf, () => {
	const consumer = {
		stream: "flume__orders__redrive",
		consumer: "shipping__label_print",
	};

	it.each([
		{ subject: ACK_SUBJECT, settles: true },
		{ subject: DOMAIN_ACK_SUBJECT, settles: true },
		{
			subject: ACK_SUBJECT.replace("shipping", "billing"),
			settles: false,
		},
		{
			subject: ACK_SUBJECT.replace("__redrive", ""),
			settles: false,
		},
		{ subject: "$JS.API.STREAM.INFO.flume__orders", settles: false },
	])("is $settles for $subject", ({ subject, settles }) => {
		expect(settlesDeliveryOf(consumer, subject)).toBe(settles);
	});
});
