import { type Event, type EventHandler, type HandlerContext } from "../index";

export class HeldHandler implements EventHandler {
	private readonly entering = Promise.withResolvers<AbortSignal>();
	private readonly ending = Promise.withResolvers<void>();
	readonly entered = this.entering.promise;
	runs = 0;

	async handle(_event: Event, { signal }: HandlerContext): Promise<void> {
		this.runs += 1;
		this.entering.resolve(signal);

		await this.ending.promise;
	}

	release(): void {
		this.ending.resolve();
	}

	fail(cause: Error): void {
		this.ending.promise.catch(() => {});
		this.ending.reject(cause);
	}
}
