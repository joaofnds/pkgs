export const redisDataCommands = [
	"+ping",
	"+hello",
	"+client|setname",
	"+client|setinfo",
	"+get",
	"+type",
	"+xinfo|groups",
	"+xreadgroup",
	"+xautoclaim",
	"+xpending",
	"+xack",
] as const;
