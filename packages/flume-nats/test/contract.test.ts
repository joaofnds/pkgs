import { brokerContractTests } from "@joaofnds/flume-tck";

import { nats } from "./nats-profile";

brokerContractTests(nats);
