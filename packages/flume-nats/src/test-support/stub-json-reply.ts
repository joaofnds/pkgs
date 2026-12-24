import { Msg } from "@nats-io/transport-node";

export class StubJsonReply implements Msg {
	readonly subject = "_INBOX.reply";
	readonly sid = 1;
	readonly data: Uint8Array;

	constructor(body: unknown) {
		this.data = new TextEncoder().encode(JSON.stringify(body));
	}

	respond(): boolean {
		throw new Error("nobody answers a reply");
	}

	respondRequest(): Promise<Msg> {
		throw new Error("nobody answers a reply");
	}

	json<T>(): T {
		return JSON.parse(this.string());
	}

	string(): string {
		return new TextDecoder().decode(this.data);
	}
}
