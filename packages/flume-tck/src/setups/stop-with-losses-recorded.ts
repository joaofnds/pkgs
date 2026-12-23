import { Flume } from "@joaofnds/flume";

export function stopWithLossesRecorded(app: Flume): Promise<void> {
	return app.stop();
}
