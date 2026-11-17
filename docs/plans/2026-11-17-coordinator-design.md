# Local coordinator

Use a standalone TypeScript process with the existing tsx and ws dependencies. MCP requests and replies use one JSON-RPC message per line on stdio. Independent requests run concurrently so a pending wait does not prevent board operations.

The client pairs over loopback HTTP with coordinate scope, stores its bearer token in the user config directory with mode 600, and calls the existing API over an authenticated loopback WebSocket. An explicit allowlist exposes board operations without approval or merge tools. Task codes and waits resolve against the selected project.

Milestones are queued in memory and consumed by matching wait calls. The client reconnects using the last event sequence and server boot identifier; expired history asks the assistant to reconcile against the board. A bounded queue and timeout keep waiting finite. A new process begins at the current server cursor.

A stand-in HTTP/WebSocket server verifies pairing, private output, API arguments, milestone filtering, timeout, replay and concurrent MCP requests. Remote server coverage verifies restricted pairing and replay from sequence zero. Run only changed test files, typecheck, and build. No UI layout changes are required.
