import { describe, expect, it } from "bun:test";
import { SettlementUnconfirmedError } from "../adapter";
import {
	JsonEncodingError,
	ParkingLostError,
	TopologyLostError,
} from "../index";
import { CausedError } from "./caused-error";
import { observeFailure } from "./observe-failure";

const cause = new RangeError("reply timed out");

describe(CausedError, () => {
	it.each([
		["an unconfirmed settlement", new SettlementUnconfirmedError(cause)],
		["a lost topic", new TopologyLostError({ lost: ["messages"], cause })],
		["a lost parking", new ParkingLostError(cause)],
		["a payload with no JSON form", new JsonEncodingError(cause)],
	])("tells a probe the cause of %s", (_, error) => {
		expect(observeFailure(error).message).toEndWith(
			" (RangeError: reply timed out)",
		);
	});
});
