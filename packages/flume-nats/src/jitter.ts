export function jittered(nominalMs: number, sample: number): number {
	return Math.round(nominalMs * (1 - 0.2 * sample));
}
