type Original = (...args: unknown[]) => Promise<unknown>;

/**
 * A view of `target` in which `around` stands in for its method `name`, given
 * that method bound to `target`. Every other member reads through unchanged,
 * a method bound to `target` and any other value as it is.
 */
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

			if (property === name)
				return (...args: unknown[]) => around(original, ...args);

			return value.bind(object);
		},
	});
}
