import { describe, expect, it } from "bun:test";
import { SettlementUnconfirmedError } from "@joaofnds/flume";
import {
	Msg,
	MsgHdrs,
	NatsConnection,
	NoRespondersError,
	Payload,
	RequestError,
	RequestOptions,
	TimeoutError,
} from "@nats-io/transport-node";
import { rejectionOf } from "../test/rejection-of";
import { NotAJetStreamDeliveryError } from "./not-a-jetstream-delivery-error";
import { ReplyDelivery, settlesDeliveryOf } from "./reply-delivery";

const ACK_SUBJECT =
	"$JS.ACK.flume__orders__redrive.shipping__label_print.3.42.7.1700000000123456789.0";
const DOMAIN_ACK_SUBJECT =
	"$JS.ACK.hub.ACCOUNTHASH.flume__orders__redrive.shipping__label_print.3.42.7.1700000000123456789.0.token";

class ReplyMsg implements Msg {
	readonly subject = "_INBOX.pull";
	readonly sid = 1;
	readonly data = new Uint8Array([1, 2]);
	readonly headers?: MsgHdrs;

	constructor(readonly reply?: string) {}

	respond(): boolean {
		throw new Error("a delivery settles by request");
	}

	json<T>(): T {
		throw new Error("not read by a delivery");
	}

	string(): string {
		throw new Error("not read by a delivery");
	}
}

class SpyRequests implements Pick<NatsConnection, "request"> {
	readonly sent: { subject: string; payload: string; timeout: number }[] = [];

	constructor(
		private readonly answer: () => Promise<Msg> = async () => new ReplyMsg(),
	) {}

	async request(
		subject: string,
		payload?: Payload,
		opts?: RequestOptions,
	): Promise<Msg> {
		this.sent.push({
			subject,
			payload: String(payload),
			timeout: opts?.timeout ?? 0,
		});
		return this.answer();
	}
}

describe(ReplyDelivery, () => {
	it("reads its stream position, attempt and store time from the server's acknowledgement subject", () => {
		const delivery = new ReplyDelivery(
			new ReplyMsg(ACK_SUBJECT),
			new SpyRequests(),
		);

		expect([
			delivery.seq,
			delivery.info.deliveryCount,
			delivery.timestampNanos,
		]).toEqual([42, 3, 1700000000123456789n]);
	});

	it("reads them from an acknowledgement subject that names a domain and an account", () => {
		const delivery = new ReplyDelivery(
			new ReplyMsg(DOMAIN_ACK_SUBJECT),
			new SpyRequests(),
		);

		expect([
			delivery.seq,
			delivery.info.deliveryCount,
			delivery.timestampNanos,
		]).toEqual([42, 3, 1700000000123456789n]);
	});

	it.each([
		{
			settlement: "an acknowledgement",
			settle: (delivery: ReplyDelivery) => delivery.acknowledge(),
			payload: "+ACK",
			timeout: 5_000,
		},
		{
			settlement: "an extension",
			settle: (delivery: ReplyDelivery) => delivery.extend(),
			payload: "+WPI",
			timeout: 1_000,
		},
		{
			settlement: "a hand-back",
			settle: (delivery: ReplyDelivery) => delivery.handBack(),
			payload: "-NAK",
			timeout: 1_000,
		},
		{
			settlement: "a hand-back after a delay",
			settle: (delivery: ReplyDelivery) => delivery.handBack(1_500),
			payload: '-NAK {"delay":1500000000}',
			timeout: 1_000,
		},
	])(
		"asks the server to confirm $settlement",
		async ({ settle, payload, timeout }) => {
			const requests = new SpyRequests();

			await settle(new ReplyDelivery(new ReplyMsg(ACK_SUBJECT), requests));

			expect(requests.sent).toEqual([
				{ subject: ACK_SUBJECT, payload, timeout },
			]);
		},
	);

	it.each([
		{ unanswered: "a timeout", failure: new TimeoutError() },
		{
			unanswered: "no leader to take it",
			failure: new RequestError("no responders", {
				cause: new NoRespondersError(ACK_SUBJECT),
			}),
		},
	])(
		"fails a settlement that met $unanswered as unconfirmed",
		async ({ failure }) => {
			const delivery = new ReplyDelivery(
				new ReplyMsg(ACK_SUBJECT),
				new SpyRequests(() => Promise.reject(failure)),
			);

			expect(await rejectionOf(delivery.handBack())).toEqual(
				expect.objectContaining({
					constructor: SettlementUnconfirmedError,
					cause: failure,
				}),
			);
		},
	);

	it("fails a settlement the server denies with the denial", async () => {
		const denial = new RequestError("denied");
		const delivery = new ReplyDelivery(
			new ReplyMsg(ACK_SUBJECT),
			new SpyRequests(() => Promise.reject(denial)),
		);

		expect(await rejectionOf(delivery.acknowledge())).toBe(denial);
	});

	describe("when its reply is not an acknowledgement subject", () => {
		it.each([undefined, "_INBOX.abc", "$JS.ACK.too.short"])(
			"refuses the reply %p",
			(reply) => {
				expect(
					() => new ReplyDelivery(new ReplyMsg(reply), new SpyRequests()),
				).toThrow(NotAJetStreamDeliveryError);
			},
		);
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
