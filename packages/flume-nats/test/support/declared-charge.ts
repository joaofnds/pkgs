import { Topic } from "@joaofnds/flume";
import { RecordingHandler } from "@joaofnds/flume/testing";

import { OpenedFlumes } from "./opened-flumes";

export async function declaredCharge(topic: Topic): Promise<void> {
	await using flumes = new OpenedFlumes();
	const flume = flumes.open();

	flume.topic(topic.name);
	flume.on(
		{ topic: topic.name, subscription: "charge" },
		new RecordingHandler(),
	);
	await flume.declare();
}
