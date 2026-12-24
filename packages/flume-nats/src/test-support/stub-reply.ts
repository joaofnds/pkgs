import { Msg, MsgHdrs } from "@nats-io/transport-node";

export class StubReply implements Msg {
	readonly subject = "_INBOX.pull";
	readonly sid = 1;
	readonly data = new Uint8Array([1, 2]);
	readonly headers?: MsgHdrs;

	constructor(readonly reply?: string) {}

	respond(): boolean {
		throw new Error("a delivery settles by request");
	}

	respondRequest(): Promise<Msg> {
		throw new Error("a delivery settles by request");
	}

	json<T>(): T {
		throw new Error("not read by a delivery");
	}

	string(): string {
		throw new Error("not read by a delivery");
	}
}
