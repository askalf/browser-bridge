# browser-bridge architecture

Back to the [README](../README.md).

## Architecture

```mermaid
flowchart LR
    C["CDP client<br/>Playwright · Puppeteer · raw WS"] -->|":9222"| P["cdp-proxy.mjs<br/>token · Host gate · origin lock"]
    M["MCP client"] -->|":9225 /mcp"| S["mcp-server.mjs<br/>17 tools, CDP client of the bridge"]
    S --> P
    P -->|"shared"| B["Chromium<br/>127.0.0.1 · non-root · stealth"]
    P -->|"isolated ?session="| K["session-broker.mjs<br/>one Chromium per connection, cap + idle reap"]
    K --> B2["Chromium ×N"]
    B --> R["proxy-auth-relay.mjs<br/>127.0.0.1, only with user:pass"]
    R -->|"Proxy-Authorization"| U["upstream proxy / VPN"]
    U --> W["the web"]
    B -.->|"/healthz /metrics"| H[":9224 container-internal"]
```

- **Launcher** ([`launch.mjs`](../launch.mjs)) starts Chromium through puppeteer-core with no evasion scripts. Flags cover what headless mode gets wrong: a user agent without `Headless`, a 1920×1080 window on a 1920×1080 screen, a pointer that can hover, `en-US,en`, `--enable-automation` gone. The user agent is built at startup from `chromium --version` ([`ua.mjs`](../ua.mjs)) so it can never claim a version the engine is not, and the client hints that flag blanks are put back per page ([`client-hints.mjs`](../client-hints.mjs)). See [Fingerprint](fingerprint.md).
- **Proxy** ([`cdp-proxy.mjs`](../cdp-proxy.mjs)) fronts Chromium's loopback debugger on `0.0.0.0:9222`. It is a byte pipe with three checks at the door: token, `Host`, and the WebSocket URL. Chromium rejects DNS names in `Host`, which is why remote CDP usually means digging up a container IP; the proxy presents loopback upstream so `connectOverCDP('http://browser:9222')` works by service name once auth is on.
- **Broker** ([`session-broker.mjs`](../session-broker.mjs)) is opt-in. In `isolated` mode each connection gets its own Chromium process, with a concurrency cap and an idle reaper; named sessions survive reconnects.
- **Reaper** closes idle blank tabs, pages idle past a TTL, and pages beyond a hard count, measured from last navigation so an actively reused page is never touched.
- **Health** ([`/healthz`](configuration.md#health-and-metrics)) returns `503` only when the CDP connection is gone. A wedged-but-connected browser reports `"pageCheck":"degraded"`; a proxy in fallback reports `"egress":"direct"`, still `200`, so an autoheal never turns a degraded egress into a restart loop.
