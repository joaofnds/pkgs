# @joaofnds/flume-bench

A private load run of flume under Node, on replicated servers in Docker. A release
waits for it, and it is not part of the test suite. It takes about three minutes.

```sh
bun run nx load:redis @joaofnds/flume-bench
bun run nx load:nats @joaofnds/flume-bench
```

On Redis an emit resolves once the replica holds the event, and on NATS once two of
three servers do.

- `steady load` offers 200 events a second for a minute to four instances of a
  service, with two shared subscriptions and one broadcast. Most events are 512 bytes
  and take 5 ms to handle, and a few reach 59 KiB and 100 ms. Latencies count from the
  moment an event was due, so a server that falls behind shows in them.
- `backlog drain` starts the same four instances on 10,000 events that already wait.
- `speed` emits 100,000 events of 1 kB with 1,000 emits waiting at a time, then
  handles them in one instance with 64 slots and handlers that return at once.

Each fails when an event is handled twice, when an emit ends without a confirmation, or
when an event is still unhandled after two minutes, which is how a lost one looks. No
figure fails a run, since each depends on the machine. Compare only runs of one machine.
`speed` stops at its last event, so it misses one that would come a second time later.

A run that is interrupted still removes its containers. After one that was killed,
remove the Compose project it left, whose name starts with `pkgs-test-`.
