# Local Kernel execution in Runtime

Project settings → Workspace shows **Kernel execution** when a local project has a Kernel binding. Use an existing Kernel Task ID and its current revision to start a Run. Use an existing Run ID to follow work started from another client. Kernel continues to own execution when the Runtime window or process closes. Reopen Runtime to see the recovered Run and Attempt IDs. The panel updates as Kernel events arrive.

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

## Enroll a desktop for Cloud reservation

The operator may install a public `kernel-cloud-reservation.json` record in the desktop data directory. Use a regular file of at most 32 KiB and include exactly these fields.

| Field | Value |
|---|---|
| `bindingId`, `accountId`, `principalId` | The private issuer's binding ID, lowercase EVM wallet and Kernel principal. |
| `deviceId`, `deviceEpoch` | The enrolled Runtime device ID and its positive integer epoch from the issuer. |
| `source`, `destination` | Each contains `scope` with `organizationId` and `projectId`, and `authority` with `authorityId` and positive integer `authorityEpoch`. They must match the local Kernel binding and preview. |
| `sourceOrigin`, `destinationOrigin` | Canonical HTTPS origins for the local Kernel and Cloud destination. Omit paths and trailing slashes. |
| `destinationCertificate` | The exact public PEM server certificate for the destination Kernel. |
| `issuer` | Exactly `origin` (canonical HTTPS origin), `ca` (PEM trust certificates) and `certificate` (PEM client certificate, followed by any intermediates). |

The record contains public transport certificates only. In the enrolled project's **Workspace → Kernel execution**, choose **Install Cloud reservation key**. Select the matching client private key PEM in the native file picker and confirm the enrollment and issuer. Runtime seals the key with the system keychain. Restart the desktop to load the key. Reservation stays unavailable when the keychain, key or matching local Kernel binding is missing.

After recording the intent, choose **Reserve Cloud destination** and confirm on the desktop before approving in the browser. Runtime uses the account sign-in host for the browser approval and the separate enrolled issuer for the grant. Loading the profile makes no reservation requests. Headless Runtime keeps the reservation connector disabled.

For a reservation with import pending, the archive operator can install a public `kernel-cloud-archived-task.json` record beside the enrollment. Use a regular JSON file of at most 2 KiB with exactly five fields. Copy `intentKey`, `sourceReceiptId`, `taskId` and `taskRevision` from the source Kernel's current, verified retained single-task archive registration (`RetainedTaskArchiveRegistration.intentKey` and `.subject`). Copy `destinationReceiptId` from the matching Kernel destination reservation receipt. The archive registration must be the one used by the source Kernel's operator-authorized archive reader for the enrolled principal.

Open the Cloud preview and choose **Select archived task**. The native confirmation shows the exact task revision and both receipts. Runtime saves that selection once confirmed and recovers it after restarting with the matching account, archive registration and reservation. Remove the operator record to hide the selection. Export requires separate approval. Choose **Approve export in browser** and review the selected revision, source receipt and payload digest before signing. Return to Runtime and choose **Load approved archive** while that approval is current, including after restarting Runtime with the same signed-in device session. Runtime reads from the enrolled source and keeps the verified result in memory until the permit expires. Staging requires its own approval. After restarting Runtime, load the archive again using a current approval.

For a trial with a separate sign-in host, launch Runtime with `PERKOS_ACCOUNT_ISSUER` set to the trial HTTPS issuer origin and `PERKOS_ACCOUNT_AUTHORIZE_URL` set to the trusted HTTPS sign-in page. Runtime opens Cloud approval on that page's origin. Use a fresh desktop data directory for the trial account.

## Follow an enrolled Cloud run

The authorized Cloud card receives a stable admission key from its issuer. Runtime stores the public enrollment separately from the start and follow credentials, which use the system's protected store. The follow credential is bound to the Run and Attempt in the saved receipt. Runtime opens that Run's history at its beginning, then resumes from the last confirmed cursor after a restart. When the follow credential is unavailable, the card stays held and resumes once access is available.

For a desktop enrolled by an operator, configure `approval` with the exact `bindingId` and `approvalId`. Runtime requests Start from the signed-in account when the person starts the card. It requests Follow after saving the admission receipt and verifies that both responses name the approved HTTPS origin, certificate, authority, task, revision, principal and configuration. The descriptor and admission journal contain identifiers. A new sign-in cannot reuse an approval tied to the previous session. The protected store holds the short-lived credentials. Descriptors with a manually staged `startRequestId` keep their original behavior.
