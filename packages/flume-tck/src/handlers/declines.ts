import { PermanentFailure } from "@joaofnds/flume";

export async function declines(): Promise<never> {
	throw new PermanentFailure("the order cannot be charged");
}
