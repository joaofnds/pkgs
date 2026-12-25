type Original = (...args: unknown[]) => Promise<unknown>;

export function intercepting<T extends object>(
	target: T,
	name: keyof T & string,
	around: (original: Original, ...args: unknown[]) => Promise<unknown>,
): T {
	return new Proxy(target, {
		get(object, property) {
			const value = Reflect.get(object, property, object);
			if (typeof value !== "function") return value;

			const original: Original = (...args) =>
				Reflect.apply(value, object, args);

			if (property === name) {
				return (...args: unknown[]) => around(original, ...args);
			}

			return value.bind(object);
		},
	});
}
