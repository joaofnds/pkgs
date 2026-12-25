export class Injected<T> {
	private injected?: { readonly value: T };

	inject(value: T): () => void {
		const injected = { value };

		this.injected = injected;

		return () => {
			if (this.injected === injected) this.injected = undefined;
		};
	}

	maybeValue(): T | undefined {
		return this.injected?.value;
	}
}
