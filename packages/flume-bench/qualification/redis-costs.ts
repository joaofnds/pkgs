import assert from "node:assert/strict";
import { createClient } from "redis";
import { redisAdminUrl } from "../benchmark/bench-endpoints";
import { bySize } from "./by-size";
import { awaitedMicros } from "./timing";

const APPENDED = "costs:rtt";
const PENDING = "costs:pending";
const GROUP = "g";
const PAGE = 4;

type RedisClient = ReturnType<typeof redisClient>;

export async function redisCosts() {
	const client = redisClient();

	await client.connect();
	try {
		const info = await client.info("server");

		return {
			version: info.match(/redis_version:(\S+)/)?.[1],
			xadd: await bySize((size) => appendCost(client, size)),
			...(await pendingPageCosts(client)),
		};
	} finally {
		await client.close();
	}
}

function redisClient() {
	return createClient({
		url: redisAdminUrl,
		RESP: 2,
		socket: { connectTimeout: 2000, reconnectStrategy: false },
	}).on("error", () => {});
}

async function appendCost(client: RedisClient, size: number) {
	const payload = Buffer.alloc(size, 120);
	const cost = await awaitedMicros({ warmup: 200, count: 1000 }, () =>
		client.xAdd(APPENDED, "*", { payload }),
	);

	await client.del(APPENDED);

	return cost;
}

async function pendingPageCosts(client: RedisClient) {
	const ids = await pendingPage(client);

	return {
		pendingPageById: await awaitedMicros({ warmup: 500, count: 2000 }, () =>
			Promise.all(
				ids.map((id) => client.xPendingRange(PENDING, GROUP, id, id, 1)),
			),
		),
		pendingPageByRange: await awaitedMicros({ warmup: 500, count: 2000 }, () =>
			client.xPendingRange(PENDING, GROUP, ids[0], ids[PAGE - 1], PAGE),
		),
	};
}

async function pendingPage(client: RedisClient): Promise<string[]> {
	const ids: string[] = [];

	await client.xGroupCreate(PENDING, GROUP, "0", { MKSTREAM: true });

	for (let entry = 0; entry < PAGE; entry += 1)
		ids.push(await client.xAdd(PENDING, "*", { payload: "x" }));

	await client.xReadGroup(
		GROUP,
		"dead",
		{ key: PENDING, id: ">" },
		{ COUNT: PAGE },
	);

	const pending = await client.xPendingRange(
		PENDING,
		GROUP,
		"-",
		"+",
		PAGE + 1,
	);

	assert.equal(pending.length, PAGE, "a page of four pending entries");

	return ids;
}
