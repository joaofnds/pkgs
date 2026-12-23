import { connect } from "@nats-io/transport-node";
import { brokerUrl } from "../broker-url";

const IN_PROCESS = JSON.stringify({
	error: {
		code: 503,
		err_code: 10158,
		description: "duplicate message id is in process",
	},
});
const STORED = JSON.stringify({ stream: "flume__orders", seq: 1 });

export interface InProcessAnswers extends AsyncDisposable {
	readonly requests: number;
	silence(): void;
	store(): void;
}

export async function inProcessAnswers(
	subject: string,
): Promise<InProcessAnswers> {
	const connection = await connect({ servers: brokerUrl() });
	let answer: string | undefined = IN_PROCESS;
	let requests = 0;

	connection.subscribe(subject, {
		callback: (_, request) => {
			requests++;

			if (answer !== undefined) request.respond(answer);
		},
	});
	await connection.flush();

	return {
		get requests() {
			return requests;
		},
		silence() {
			answer = undefined;
		},
		store() {
			answer = STORED;
		},
		[Symbol.asyncDispose]: () => connection.close(),
	};
}
