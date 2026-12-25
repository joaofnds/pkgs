export class ScriptedServer {
	readonly sent: string[][] = [];
	private readonly replies: PromiseWithResolvers<void>[] = [];

	readonly send = (ids: readonly string[]): Promise<void> => {
		this.sent.push(Array.from(ids));

		const reply = Promise.withResolvers<void>();

		this.replies.push(reply);

		return reply.promise;
	};

	answer(): void {
		this.replies.shift()?.resolve();
	}

	refuse(error: Error): void {
		this.replies.shift()?.reject(error);
	}
}
