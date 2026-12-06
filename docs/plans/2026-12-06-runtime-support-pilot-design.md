# Runtime Support pilot

Choose one Runtime installation as the intake host. On that computer, open the
user menu, choose **Support**, then **Team inbox**. Reports are stored in that
installation's SQLite database. They stay there across restarts and are not
copied by project sync.

## Report from a paired device

From the user menu, open **Support** to send a report and follow its status.
The user menu also has **Documentation** with instructions and an MCP example.
A paired agent can discover `support_help`, `support_report`, and `support_my_reports` in its
existing Runtime MCP tool list. Reload the MCP tool list after updating the
coordinator. Reports from paired devices reach the same Team inbox.

## Invite a reporter

Enable device access in Runtime settings. For reporters on other computers,
configure Device HTTPS in the host's Runtime data directory before restarting
it. Set `address` (a private IPv4 address) and `hostname` in `web-https.json`.
Place the key and a certificate trusted by reporters and valid for that
hostname in `web-https-key.pem` and `web-https-cert.pem`. The browser link and
MCP endpoint appear in **Reporter access**. The loopback address works only
on the intake computer.

Create a separate key per person or agent. Share the key privately, separately
from the link. A browser reporter opens the link and enters the key. An MCP
client connects using Streamable HTTP and sends `Authorization: Bearer <key>`.
A former reporter can be removed with **Revoke access**.

Use `support_help` to read the reporting guide directly in MCP. The pilot
accepts the MCP protocol revisions 2025-03-26, 2025-06-18 and
2025-11-25. Its tool surface is limited to:

- `support_report` with `requestId`, `kind` (`bug` or `improvement`), `title`
  and `description`. `expected` and `impact` are optional. Keep the same
  `requestId` and report content if a response is lost.
- `support_my_reports` returns the latest receipts and their status for this key.

Reporters choose what to include. Browser and MCP reports use the same
validation and storage, with a daily cap per key. The team inbox and all task
actions require the intake computer's desktop window.

## Triage and follow up

Open a report in **To review** and choose the destination project. Review the title and write the
task brief for the builder, then use **Create task**. Runtime keeps the support
reference with the backlog task and the task link with the original report.
Creating it again after a lost reply reuses the same task. A reporter sees
**Accepted** once a task exists and **Resolved** when the task reaches Done.
Only the team can see the destination project and task identifier.
