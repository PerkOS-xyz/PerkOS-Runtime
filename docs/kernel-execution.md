# Local Kernel execution in Runtime

Project settings → Workspace shows **Kernel execution** when a local project has a Kernel binding. Use an existing Kernel Task ID and its current revision to start a Run. Use an existing Run ID to follow work started from another client. Kernel continues to own execution when the Runtime window or process closes. Reopen Runtime and refresh Kernel status to see its recovered state.

Run Kernel on HTTPS loopback with TLS 1.3, using a certificate for its loopback IP. Set up the project, execution configuration and reviewer session at Kernel. The Runtime host operator places `kernel-execution.json` in Runtime's data directory with mode 0600 and these fields:

| Field | Value |
|---|---|
| `runtimeProjectId`, `runtimeOrgId` | The IDs of the local Runtime project and business. |
| `origin` | The Kernel origin, such as `https://127.0.0.1:3171`. |
| `certificate` | The exact PEM server certificate trusted for that origin. |
| `token`, `principalId` | The Kernel session credential and authenticated principal. |
| `scope` | Kernel `organizationId` and `projectId`. |
| `authority` | Kernel `authorityId` and positive `authorityEpoch`. |
| `configurationRef` | A configuration reference already registered at Kernel. |

Restart Runtime to load the binding. Admission sends references to the existing Kernel task and configuration. Runtime stores the admission key before sending the request and reuses it when a receipt is pending. A rejected admission requires checking the current task revision in Kernel. Automatic reconnection uses the last durable cursor. When Kernel rejects that cursor, **Replay Kernel history** requests a fresh replay using the current configured authority and session.

To verify against a synthetic Kernel, build the committed Kernel checkout in a separate directory and run `PERKOS_TEST_KERNEL_MODULE=/path/to/kernel/dist/index.js npm test -- tests/kernel-execution.test.ts`.

## Preview a Cloud transfer locally

To enable the preview, add a `cloudTransferPreview` object to the binding and restart Runtime:

| Field | Value |
|---|---|
| `account` | The operator's PerkOS `chain` and `wallet`. |
| `scope` | The intended Cloud `organizationId` and `projectId`. |
| `authority` | The intended Cloud `authorityId` and positive `authorityEpoch`. |

In **Workspace → Kernel execution**, open **Preview Cloud transfer** while signed in to the configured account. The project must originate here and its effective knowledge scope must be Open. The preview shows the account, project, source and destination identifiers, intended authority, and a stable intent key. The proposed metadata is limited to the intent and those source, destination and authority identifiers.

**Record transfer intent** verifies the displayed revision against the current account, privacy and binding before and after local confirmation. Runtime saves a local receipt with the intent key and date. Reopen the preview to recover the receipt after restarting. Cloud transfer and grants require a separate flow.
