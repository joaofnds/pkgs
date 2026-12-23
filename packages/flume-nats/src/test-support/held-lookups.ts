export class HeldLookups {
	readonly asked: string[] = [];
	private readonly held: PromiseWithResolvers<unknown>[] = [];

	readonly info = (stream: string): Promise<unknown> => {
		const lookup = Promise.withResolvers<unknown>();

		this.asked.push(stream);
		this.held.push(lookup);

		return lookup.promise;
	};

	fail(cause: Error): void {
		for (const lookup of this.held.splice(0)) lookup.reject(cause);
	}
}
