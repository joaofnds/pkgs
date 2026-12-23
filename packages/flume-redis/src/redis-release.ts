export interface RedisRelease {
	readonly major: number;
	readonly minor: number;
}

export const MINIMUM_RELEASE: RedisRelease = { major: 7, minor: 2 };
