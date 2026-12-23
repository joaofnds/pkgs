import { type Event, type EventHandler, type HandlerContext } from "../index";

export class AbortObeyingHandler implements EventHandler {
	async handle(_event: Event, { signal }: HandlerContext): Promise<void> {
		const aborted = Promise.withResolvers<void>();

		signal.addEventListener("abort", () =>
			aborted.reject(new Error("gave up")),
		);

		await aborted.promise;
	}
}
