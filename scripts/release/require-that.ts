import { ReleaseRefusedError } from "./release-refused-error.ts";

export function requireThat(
	condition: boolean,
	reasonToRefuse: string,
): asserts condition {
	if (!condition) throw new ReleaseRefusedError(reasonToRefuse);
}
