import { Bytes, ParkingAddress } from "@joaofnds/flume";
import { FakeServer } from "@joaofnds/flume/testing";

export class ParksWithoutDeduplication extends FakeServer {
	override park(destination: ParkingAddress, frame: Bytes): void {
		this.record(destination, frame);
	}
}
