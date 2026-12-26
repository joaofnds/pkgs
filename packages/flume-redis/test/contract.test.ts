import { brokerContractTests } from "@joaofnds/flume-tck";

import { redis } from "./redis-profile";

brokerContractTests(redis);
