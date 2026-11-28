import { Status } from "@nats-io/nats-core";
import { StatusEmitter } from "../connection-lifecycle";

export class FakeConnection implements StatusEmitter {
	constructor(private readonly statuses: Status[] = []) {}

	async *status(): AsyncIterable<Status> {
		for (const status of this.statuses) yield status;
	}
}
