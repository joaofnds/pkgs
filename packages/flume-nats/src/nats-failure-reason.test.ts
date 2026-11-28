import { expect, it } from "bun:test";
import {
	AuthorizationError,
	ConnectionError,
	RequestError,
} from "@nats-io/nats-core";
import { natsConnectionFailure } from "./nats-failure-reason";

it.each([
	{
		cause: Object.assign(new Error("temporary DNS failure"), {
			code: "EAI_AGAIN",
		}),
		reason: "exhausted",
	},
	{
		cause: new AuthorizationError("authorization violation"),
		reason: "refused",
	},
	{
		cause: Object.assign(new Error("invalid hostname"), { code: "ENOTFOUND" }),
		reason: "failed",
	},
])(
	"classifies the underlying SDK connection failure as $reason",
	({ cause, reason }) => {
		const failure = new RequestError("request failed", {
			cause: new ConnectionError("connection failed", { cause }),
		});
		expect(natsConnectionFailure(failure)).toBe(reason);
	},
);
