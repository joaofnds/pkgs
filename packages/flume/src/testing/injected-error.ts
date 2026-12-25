import { Injected } from "./injected";

export class InjectedError {
	private readonly injected = new Injected<unknown>();

	inject(error: unknown): () => void {
		return this.injected.inject(error);
	}

	maybeError(): unknown {
		return this.injected.maybeValue();
	}

	throwIfInjected(): void {
		const error = this.injected.maybeValue();
		if (error !== undefined) throw error;
	}
}
