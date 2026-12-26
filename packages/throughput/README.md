# @joaofnds/throughput

Measure the throughput of anything, over a window that moves with time.

Packages are on GitHub Packages, so [set up its registry](../../README.md#install) first.

```sh
bun add @joaofnds/throughput
```

```ts
import { createServer } from "node:http";

import { Throughput } from "@joaofnds/throughput";

const throughput = new Throughput({ probeSize: 60, probeInterval: 1000 });

createServer((_request, response) => {
  throughput.hit();
  console.log(`${throughput.perSecond()} requests/s`);
  response.end();
}).listen(8080);
```

It counts hits in probes, here of 1000 ms each, and reports the rate of the last 60 that
ended. Run this server and test it with [vegeta](https://github.com/tsenart/vegeta):

```sh
vegeta attack -duration=5m -rate=1000/1s <<< "GET http://localhost:8080/" > /dev/null
```

The rate climbs for a minute, until the window is full, and settles at 1000 requests/s.
About a minute after the last request it is 0 again.

`perProbe()`, `perMillisecond()`, `perMinute()` and `perHour()` report the same rate for
other periods.

There is no timer behind it, so nothing has to be started or stopped. It reads
`performance.now()`, and in a test you can pass a `clock` of your own, with a `now()` in
milliseconds.
