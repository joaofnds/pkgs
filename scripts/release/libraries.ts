export const libraries = ["flume", "flume-redis", "flume-nats"] as const;

export type Library = (typeof libraries)[number];

export function isLibrary(name: string): name is Library {
	return libraries.some((library) => library === name);
}

export function packageName(library: Library): string {
	return `@joaofnds/${library}`;
}
