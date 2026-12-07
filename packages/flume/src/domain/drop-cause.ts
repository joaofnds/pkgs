import { ParkingCause } from "./dead-letter";

export type DropCause = ParkingCause | "stopped";
