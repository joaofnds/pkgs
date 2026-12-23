import { RedisConnection } from "./redis-connection";

/** The server's clock, in ms. */
export async function serverTimeMs(control: RedisConnection): Promise<number> {
	const [seconds, micros] = await control.time();

	return Number(seconds) * 1000 + Math.floor(Number(micros) / 1000);
}
