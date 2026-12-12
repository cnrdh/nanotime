# Nanotime

```sh
    # Terminal 1 (API server):
    cd /home/che/@cnrdh/t0/server && deno task dev

    # Terminal 2 (Live Emit poller — auto-selects 85443, writes to both KV & SQLite):
    cd /home/che/@cnrdh/t0/server && deno task poll

    # Terminal 3 (Web app):
    cd /home/che/@cnrdh/t0/app && deno task dev

    # Debug view (all raw Emit passes, pre-start, unknown chips, gates):
    # http://localhost:5173/race/01m9kc47jfktztms0x6rgpv8h7/debug

    # Compare Nanotime vs EQ Timing anytime:
    cd /home/che/@cnrdh/t0/server && deno task verify --resolution-ms 1000
```
