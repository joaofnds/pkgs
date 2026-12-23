export const SIZES = [1024, 4096, 61440];

/** Measures each payload size in turn, never two at once, since one would slow the other. */
export async function bySize<T>(
	measure: (size: number) => T | Promise<T>,
): Promise<Record<number, T>> {
	const measured: Record<number, T> = {};

	for (const size of SIZES) measured[size] = await measure(size);

	return measured;
}
