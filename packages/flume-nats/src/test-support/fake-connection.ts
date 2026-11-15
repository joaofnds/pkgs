import { Status } from "@nats-io/nats-core";
import { StatusEmitter } from "../connection-lifecycle";
import { ConnectionClosure } from "../consumer-drain";

export class FakeConnection implements StatusEmitter, ConnectionClosure {
	private isShut = false;
	private resolveClosed!: (cause: Error | undefined) => void;
	private readonly closedPromise = new Promise<Error | undefined>((resolve) => {
		this.resolveClosed = resolve;
	});

	constructor(private readonly statuses: Status[] = []) {}

	async *status(): AsyncIterable<Status> {
		for (const status of this.statuses) yield status;
	}

	closeWith(cause?: Error): void {
		this.isShut = true;
		this.resolveClosed(cause);
	}

	isClosed(): boolean {
		return this.isShut;
	}

	closed(): Promise<unknown> {
		return this.closedPromise;
	}
}
