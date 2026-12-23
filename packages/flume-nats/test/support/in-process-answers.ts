import { connect } from "@nats-io/transport-node";
import { brokerUrl } from "../broker-url";

export interface InProcessAnswers extends AsyncDisposable {
	readonly requests: number;
	silence(): void;
}

/** Answers each publish to the subject as JetStream answers a message id whose first message has not reached its quorum, until silenced. */
export async function inProcessAnswers(
	subject: string,
): Promise<InProcessAnswers> {
	const connection = await connect({ servers: brokerUrl() });
	let answering = true;
	let requests = 0;
	connection.subscribe(subject, {
		callback: (_, request) => {
			requests++;
			if (!answering) return;

			request.respond(
				JSON.stringify({
					error: {
						code: 503,
						err_code: 10158,
						description: "duplicate message id is in process",
					},
				}),
			);
		},
	});
	await connection.flush();
	return {
		get requests() {
			return requests;
		},
		silence() {
			answering = false;
		},
		[Symbol.asyncDispose]: () => connection.close(),
	};
}
