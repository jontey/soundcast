# Listener load test

`listeners.mjs` puts one fake-mic publisher on each channel, connects N headless listeners per channel,
holds them for a fixed time and reports:

- server CPU and memory, sampled every 5 s over the server process tree (node + mediasoup-worker).
  CPU comes from the change in cumulative CPU time; memory is `ps` RSS, plus `top` MEM on macOS,
  because macOS RSS leaves out compressed pages
- the listener counts the studio feed reports (`channel-stats` on `/ws/studio`, or `/ws/admin` on the room-era build)
- listeners that failed to connect, and listeners that dropped during the hold
- audio progress per listener: how far `<audio>.currentTime` advanced, plus inbound-rtp packets, loss and concealment
- CPU and memory of the listener browser itself

## Run

Start a server with an owner password, and configure the channels first, for example
`PUT /api/languages {"languages":["English","BM","Tamil"]}`. Then run:

```sh
node tests/load/listeners.mjs --base http://127.0.0.1:3000 --server-pid <node pid> \
  --channels English,BM,Tamil --per-channel 50 --real-per-channel 2 --duration 180 --out /tmp/load.json
```

Pre-refactor build (rooms): add `--layout rooms` (and `--slug main`).

| flag | default | meaning |
| --- | --- | --- |
| `--mode` | `inpage` | `inpage`: many listeners per page. `pages`: every listener is the real listener page in its own context |
| `--real-per-channel` | 0 | in `inpage` mode, this many listeners per channel use the real listener page (driven by a click on Start) |
| `--per-page` | 25 | `inpage` listeners per page |
| `--concurrency` | 10 | listeners connecting at once during ramp-up |
| `--password` | `$ADMIN_PASSWORD` or `ownerpass` | owner password, used for the publishers and the studio feed |
| `--audio` | `/tmp/sc-test/speech.wav` | WAV file the fake microphone plays |

## Why `inpage`

An `inpage` listener runs the same signalling as the listener page: its own `/ws` socket, mediasoup-client
Device, recv transport, consumer and `<audio>` element, all inside a shared page. Node has no
mediasoup-client handler, so this is the cheapest way to get a real WebRTC listener.

Each mode was measured with 20 listeners on one channel (M3 Pro, listener-browser process tree):

| mode | listener browser CPU | listener browser RSS |
| --- | --- | --- |
| `inpage` | ~10% total (~0.5% per listener) | ~290 MB (~15 MB per listener) |
| `pages` | ~240% total (~12% per listener) | ~2.6 GB (~130 MB per listener) |

With `pages`, 150 listeners would need about 18 cores on the client, so the client would bottleneck
before the server. The default therefore runs the bulk in `inpage` mode and uses `--real-per-channel`
to keep a few real listener pages in the mix.
