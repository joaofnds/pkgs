import { Flume } from "@joaofnds/flume";

/** A stop waits for every loss record in progress, so a gap whose write lands after a subscription ended still counts. */
export function finishLossRecords(app: Flume): Promise<void> {
	return app.stop();
}
