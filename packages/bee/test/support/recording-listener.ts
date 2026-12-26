export class RecordingListener {
	readonly received: unknown[] = [];
	private failure?: Error;

	failWith(failure: Error) {
		this.failure = failure;
	}

	protected record(event: unknown) {
		this.received.push(event);
		if (this.failure) throw this.failure;
	}
}
