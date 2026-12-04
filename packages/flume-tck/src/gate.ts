export class Gate {
	private readonly opened = Promise.withResolvers<void>();

	get passed(): Promise<void> {
		return this.opened.promise;
	}

	open(): void {
		this.opened.resolve();
	}
}
