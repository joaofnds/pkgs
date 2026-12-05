import { describe, expect, it } from "bun:test";
import {
	Msg,
	MsgHdrs,
	NatsConnection,
	Payload,
	RequestOptions,
} from "@nats-io/transport-node";
import { NotAJetStreamDeliveryError } from "./not-a-jetstream-delivery-error";
import { ReplyDelivery } from "./reply-delivery";

const ACK_SUBJECT =
	"$JS.ACK.flume__orders__redrive.shipping__label_print.3.42.7.1700000000123456789.0";
const DOMAIN_ACK_SUBJECT =
	"$JS.ACK.hub.ACCOUNTHASH.flume__orders__redrive.shipping__label_print.3.42.7.1700000000123456789.0.token";

class SpyMsg implements Msg {
	readonly subject = "_INBOX.pull";
	readonly sid = 1;
	readonly data = new Uint8Array([1, 2]);
	readonly headers?: MsgHdrs;
	readonly responses: string[] = [];

	constructor(readonly reply?: string) {}

	respond(payload?: Payload): boolean {
		this.responses.push(String(payload));
		return true;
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
		return new SpyMsg();
	}
}

describe(ReplyDelivery, () => {
	it("reads its stream position, attempt and store time from the server's acknowledgement subject", () => {
		const delivery = new ReplyDelivery(
			new SpyMsg(ACK_SUBJECT),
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
			new SpyMsg(DOMAIN_ACK_SUBJECT),
			new SpyRequests(),
		);

		expect([
			delivery.seq,
			delivery.info.deliveryCount,
			delivery.timestampNanos,
		]).toEqual([42, 3, 1700000000123456789n]);
	});

	it("asks the server to confirm its acknowledgement", async () => {
		const requests = new SpyRequests();
		const delivery = new ReplyDelivery(new SpyMsg(ACK_SUBJECT), requests);

		const confirmed = await delivery.ackAck();

		expect([confirmed, requests.sent]).toEqual([
			true,
			[{ subject: ACK_SUBJECT, payload: "+ACK", timeout: 5_000 }],
		]);
	});

	it("asks for redelivery after a delay given in nanoseconds", () => {
		const msg = new SpyMsg(ACK_SUBJECT);

		new ReplyDelivery(msg, new SpyRequests()).nak(1_500);

		expect(msg.responses).toEqual(['-NAK {"delay":1500000000}']);
	});

	it("asks for redelivery at once when given no delay", () => {
		const msg = new SpyMsg(ACK_SUBJECT);

		new ReplyDelivery(msg, new SpyRequests()).nak();

		expect(msg.responses).toEqual(["-NAK"]);
	});

	it("tells the server it is still working on the message", () => {
		const msg = new SpyMsg(ACK_SUBJECT);

		new ReplyDelivery(msg, new SpyRequests()).working();

		expect(msg.responses).toEqual(["+WPI"]);
	});

	describe("when its reply is not an acknowledgement subject", () => {
		it.each([undefined, "_INBOX.abc", "$JS.ACK.too.short"])(
			"refuses the reply %p",
			(reply) => {
				expect(
					() => new ReplyDelivery(new SpyMsg(reply), new SpyRequests()),
				).toThrow(NotAJetStreamDeliveryError);
			},
		);
	});
});
