import { RedisTransactions } from "../../src/redis-transactions";
import { intercepting } from "../intercepting";

export function diesAfterFirstTrim(
	transactions: RedisTransactions,
): RedisTransactions {
	let runs = 0;
	return intercepting(transactions, "runSweepWork", (original, ...args) => {
		runs += 1;
		return runs === 1
			? original(...args)
			: Promise.reject(new Error("the sweep died"));
	});
}
