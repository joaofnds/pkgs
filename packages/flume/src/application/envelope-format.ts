import { MAX_EVENT_ID_PART_BYTES } from "../domain/event-id";

export const VERSION = 2;
export const TIMESTAMP_OFFSET = 1;
export const PRODUCER_LENGTH_OFFSET = 9;
export const ID_LENGTH_OFFSET = 11;
export const PAYLOAD_LENGTH_OFFSET = 13;
export const CHECKSUM_OFFSET = 15;
export const HEADER_BYTES = CHECKSUM_OFFSET + 4;

// Both encoded identity parts also occupy space in the allocated frame.
export const MAX_ENCODING_OVERHEAD = HEADER_BYTES + 4 * MAX_EVENT_ID_PART_BYTES;
