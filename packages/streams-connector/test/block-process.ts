/** Keeps the event loop from doing anything for `ms`. */
export function blockProcess(ms: number) {
	const never = new Int32Array(
		new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT),
	);

	Atomics.wait(never, 0, 0, ms);
}
