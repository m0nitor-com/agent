# m0nitor Agent

This is the distributed worker agent for [m0nitor.com](https://m0nitor.com). It performs availability and performance checks from various locations and reports back to the main console.

## Features

- **Protocol Support**: HTTP(S), Ping (ICMP/ICMPv6), TCP, UDP, DNS, SSH reachability, MySQL/MariaDB, PostgreSQL, Redis, MTR and traceroute.
- **Path diagnostics**: MTR and traceroute run numerically, then every answering hop is reverse-resolved in parallel through the probe's own resolver within a 2 second budget. The hop keeps its address as `host` and carries the PTR name as `hostname` when there is one.
- **Dual-Stack**: IPv4 and IPv6 targets, with an optional per-check or global address-family preference.
- **Egress discovery**: Periodically learns the probe's public IPv4 and IPv6 (for the console allowlist at `/ips.json`).
- **Secure**: Uses token-based authentication with the m0nitor API.
- **On-time scheduling**: Starts each check at the time the console assigned to it, independent of when the poll happened. See [Scheduling](#scheduling).
- **Resource-aware**: Detects cgroup CPU/memory (with host fallback), selects SKU budgets, micro-batches reports, and governs concurrency from RSS pressure. Event-loop lag is reported, not used to cut slots.
- **Containerized**: Ready for Docker and Kubernetes deployments.

## Quick Start

### Option 1: Docker (Recommended)

Run the worker using the pre-built Docker image.

```bash
docker run -d \
  --name m0nitor-agent \
  --restart always \
  --cpus=1 --memory=1g \
  -e API_URL="https://m0nitor.com/api" \
  -e PROBE_TOKEN="your-probe-token-here" \
  ghcr.io/m0nitor-com/agent:latest
```

Use `--cpus` / `--memory` (or Kubernetes resource limits) so the agent sees the
intended SKU via cgroup detection. Examples: `--cpus=2 --memory=2g`,
`--cpus=2 --memory=4g`.

> **Ping (ICMP/ICMPv6) checks**: The image grants its `ping` binary the `NET_RAW`
> capability, which Docker keeps in its default capability set, so ICMP and ICMPv6
> checks work out of the box. If your host or orchestrator drops capabilities (e.g.
> `--cap-drop=ALL`, restrictive Kubernetes `securityContext`), re-add it with
> `--cap-add=NET_RAW`. As an alternative you can pass
> `--sysctl net.ipv4.ping_group_range="0 2147483647"`.

### Option 2: Docker Compose

Create a `docker-compose.yml`:

```yaml
version: '3'
services:
  agent:
    image: ghcr.io/m0nitor-com/agent:latest
    restart: always
    cpus: 1
    mem_limit: 1g
    environment:
      - API_URL=https://m0nitor.com/api
      - PROBE_TOKEN=your-probe-token-here
      - LOG_LEVEL=info
    # Ping (ICMP) works by default. If your environment drops capabilities,
    # uncomment one of the following:
    # cap_add:
    #   - NET_RAW
    # sysctls:
    #   - net.ipv4.ping_group_range=0 2147483647
```

Then run:
```bash
docker-compose up -d
```

### Option 3: Manual Installation (Node.js)

**Prerequisites**: Node.js 22 or newer.

1. **Clone the repository**:
   ```bash
   git clone https://github.com/m0nitor-com/agent.git
   cd agent
   ```

2. **Install dependencies**:
   ```bash
   npm install --production
   ```

3. **Configure**:
   Copy `.env.example` to `.env` and edit it:
   ```bash
   cp .env.example .env
   nano .env
   ```
   Set `API_URL` and `PROBE_TOKEN`.

4. **Start**:
   ```bash
   npm start
   ```

   > Start it through `npm start`, not `node src/index.js`. The script raises
   > Node's response-header limit to 64 KB; on the default 16 KB, sites that ship
   > large `Link` preload headers fail to parse and are reported as unreachable.

## Configuration

All configuration is done via environment variables.

| Variable | Description | Default |
|----------|-------------|---------|
| `API_URL` | The base URL of the m0nitor API | **Required** |
| `PROBE_TOKEN` | The unique authentication token for this agent | **Required** |
| `LOG_LEVEL` | Logging verbosity (`debug`, `info`, `warn`, `error`) | `info` |
| `POLL_INTERVAL`| Time between check cycles in milliseconds | `5000` |
| `POLL_MAX_INTERVAL` | Cap for exponential backoff under consecutive poll failures (ms) when the console answers 403, 410 or 422. Set equal to `POLL_INTERVAL` to disable backoff. | `300000` |
| `POLL_TRANSIENT_MAX_INTERVAL` | Backoff cap after network errors, timeouts and 5xx answers (ms). Kept short so a probe is back on schedule right after a console restart. | `30000` |
| `POLL_REQUEST_TIMEOUT` | Hard deadline for one check poll request (ms). Stays below the 10 s console lookahead; a poll that hangs longer is aborted and sent again. | `8000` |
| `ADHOC_POLL_INTERVAL` | Fast-lane poll interval for on-demand checks (network check, admin probe test) in milliseconds. Runs independently of the main cycle. `0` disables it; on-demand work then arrives with the main poll. | `1000` |
| `PUSH_ENABLED` | Keep one websocket to the console (Reverb, Pusher protocol) and fetch on-demand checks the moment the console announces them, instead of polling every `ADHOC_POLL_INTERVAL`. The console sends the connection settings with the checks poll; without them, or while the socket is down, the agent polls as before. | `true` |
| `ADHOC_PUSH_FALLBACK_INTERVAL` | Fast-lane poll interval while the push channel is connected (ms). Only a safety net for a lost wake-up. | `30000` |
| `SKIP_SSL_VERIFY` | Skip SSL certificate verification (**INSECURE**) | `false` |
| `ALLOW_PRIVATE_TARGETS` | Global override for the SSRF guard - when `true`, the worker will accept monitor targets that resolve to private/reserved IP ranges (RFC1918, loopback, link-local, IPv6 ULA/link-local, etc.). Intended for self-hosted operators monitoring a trusted LAN. A per-monitor `allow_private_target` flag takes precedence. **Leave `false` unless you trust every monitor target.** | `false` |
| `IP_FAMILY` | Default address family for checks when a monitor does not request one (`auto`, `ipv4`, `ipv6`). `auto` lets the OS choose; a per-monitor family always takes precedence. | `auto` |
| `HEALTH_PORT` | Port for the built-in health-check HTTP server (`/health`). | `8080` |
| `AGENT_SKU` | Optional pin to a small SKU (`sku-1c1g`, `sku-2c2g`, `sku-2c4g`). Empty = use the full profile for the CPU and memory this process can see. A `worker.budgets` block from the console replaces that on the next poll. | full |
| `CONCURRENCY_LIMIT` | Maximum number of active checks across all budgets. | SKU / formula |
| `NETWORK_CONCURRENCY` | Concurrent lightweight network checks. | SKU / formula |
| `DATABASE_CONCURRENCY` | Concurrent database connections. No pools are retained. | SKU / formula |
| `DIAGNOSTIC_CONCURRENCY` | Concurrent MTR or traceroute processes. | SKU / formula |
| `HTTP_MAX_SOCKETS` | Max sockets per shared HTTP check agent (coupled to network budget). | SKU / formula |
| `HTTP_MAX_FREE_SOCKETS` | Idle sockets retained per shared HTTP check agent. HTTP checks do not use keep-alive, so this is `0` unless you raise it for a trusted setup. | `0` |
| `RESULT_QUEUE_MAX_ENTRIES` | Maximum retry queue entries. Oldest results are dropped with telemetry when full. | SKU / formula |
| `RESULT_QUEUE_MAX_BYTES` | Maximum serialized retry queue size. | SKU / formula |
| `REPORT_BATCH_MAX_SIZE` | Maximum results per micro-batched report request. | SKU / formula |
| `REPORT_BATCH_MAX_BYTES` | Maximum serialized report request size. | SKU / formula |
| `REPORT_COALESCE_IDLE_MS` | Idle flush delay for report micro-batches (ms). | `250` |
| `REPORT_MAX_IN_FLIGHT` | Max concurrent report-batch HTTP requests. | `2` |
| `SOFT_RSS_BYTES` | RSS soft limit - reduces effective concurrency. | SKU / formula |
| `HARD_RSS_BYTES` | RSS hard limit - pauses scheduler, drops oldest queued results, sets `saturated`. | SKU / formula |
| `SHUTDOWN_FLUSH_TIMEOUT` | Maximum graceful result flush time in milliseconds. | `5000` |

### Scale budgets (auto-selected)

By default the probe uses the full profile for the CPU and memory it can see:
`total = clamp(48 * cpus, 32, 256)`, database about one per core, diagnostics 1
or 2, and HTTP sockets equal to the network budget. The console publishes the
coefficients on `worker.budgets` and the probe applies them on the next poll.
Named SKUs stay available only when `AGENT_SKU` pins one.

| Shape | total | network | HTTP sockets |
|-------|------:|--------:|-------------:|
| 1 core | 48 | 46 | 46 |
| 2 cores | 96 | 92 | 92 |
| 4 cores | 192 | 186 | 186 |

Soft RSS is 55% of detected memory and hard RSS is 80%. Past the soft line the
governor steps concurrency down, but only while no check is waiting for a slot.
As soon as due checks queue up, the full ceiling is restored, because slots are
then the scarce resource. Past the hard line the governor pauses.

Event-loop delay is measured over a 15 second window and reported in the health
payload (`event_loop`). It does not reduce concurrency: a single slow stretch
used to pin the cumulative p99 for the life of the process and leave a probe on
one slot.

HTTP checks open a fresh connection and keep no idle sockets. Node counts free
sockets per host, so retaining them would hold a TLS session for every target
ever checked, grow RSS over time, and make measured response times depend on
whether the pool still had a warm connection to that host.

ENV overrides still work, then are normalized so network/db/diag and HTTP sockets
stay within the total budget.

Startup logs include the detected resources and chosen budgets. Health payloads
expose governor state, the resolved `budgets` (CPUs, memory, slot ceilings,
socket count, RSS limits, effective total), coalescer telemetry, and `saturated`
when hard pressure trips.

> Response headers are parsed up to 64 KB (`--max-http-header-size`, set in
> the start script and in the image). Node's 16 KB default rejects real-world
> sites outright. Raise it further only if you need to: the limit bounds how
> much a remote server can make this process buffer per response.

> **Security Warnings**:
> - Only set `SKIP_SSL_VERIFY=true` in development environments with self-signed certificates. Never use this in production as it allows man-in-the-middle attacks.
> - `ALLOW_PRIVATE_TARGETS=true` disables SSRF egress protection globally. Use only on isolated worker instances where every operator is trusted to define monitor targets.

## Scheduling

The console gives every check a fixed due time. Checks with the same interval
are spread across it, so they do not all start in the same second.

- **Lookahead**: a poll returns checks due within the next few seconds, each
  with `due_at` (epoch ms, console clock) and a `slot_id`. The agent keeps them
  in a local schedule and starts each one at its due time. One timer is armed
  for the next due time; there is no busy loop. A missed poll therefore does
  not cost a run.
- **Clock offset**: every poll response carries `server_time`. The agent
  compares it with the midpoint of the request and keeps a smoothed offset, so
  checks start on console time even when the host clock is off. NTP on the
  host is recommended but not required.
- **No double runs**: a check stays occupied from receipt until the console
  has answered its report, not just until the result exists. The console also
  hands out each check to one poll only, and drops a second report for the
  same slot.
- **Slow checks stay on time**: when a check ran close to its interval (a
  timeout, a slow target), its next slot is due right after the report. The
  agent then polls at once instead of waiting for the regular poll, at most
  once per second and never during a backoff. Without that, such a check
  started a little later on every run.
- **Own poll connection**: the check poll has a connection of its own and an
  8 second deadline, so a stalled report request or a hung socket cannot hold
  back legs that are due.
- **Reports**: each result carries `slot_id`, `scheduled_at` and
  `started_at`, so the console can measure how late a check started.
- **Falling behind**: a check that is a full interval late when its timer
  fires is skipped rather than run back to back with the next one.
- **Older consoles**: without `due_at` the agent runs checks as soon as they
  arrive, as before.

The agent advertises `X-Agent-Contract-Version: 4` and uses contract 3 for reports until the console confirms support. Contract 4 identifies each result by its position, monitor, slot and poll attempt. Missing acknowledgements are retried. The health
payload has a `schedule` block: pending and held checks, start delay
p50/p95/p99 in ms, late starts, skipped slots and the clock offset.

## Performance verification

Run `npm run benchmark` for the fair, budgeted runtime and
`npm run benchmark:legacy` for the fixed-chunk comparison. Set
`BENCH_PROFILE=typical` for the representative mix and `BENCH_SKU=sku-2c2g`
(or `sku-1c1g` / `sku-2c4g`) to pin concurrency. `npm run benchmark:schedule`
measures start delay against the due time for checks spread over a window
(`BENCH_SCHEDULED`, `BENCH_WINDOW_MS`). The harness uses synthetic
timers only - see `bench/README.md` for honesty notes and optional Docker
`--cpus` / `--memory` smoke commands.

## Deployment / Updates

The agent is stateless by default. To retain scheduled retries across restarts, optionally set `RESULT_QUEUE_DIR` to an existing absolute private directory (mode 0700, owned by this agent, never shared across probes). Snapshots are bounded by `RESULT_QUEUE_MAX_BYTES`. Only compact results without diagnostic payloads are restored for up to two minutes. Health reports the persistence state. To update, pull the latest Docker image and restart the container.

```bash
docker pull ghcr.io/m0nitor-com/agent:latest
docker stop m0nitor-agent
docker rm m0nitor-agent
# Run again with your original command
```

## Contributing

Pull requests are welcome. For major changes, please open an issue first to discuss what you would like to change.

## License

[MIT](LICENSE)
