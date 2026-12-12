# PerkOS Runtime user guide

## Getting started

### Run your first task

1. Open Runtime and complete setup. Choose a model or connect an agent you can already run.
2. Open **Projects → New project**. Choose **Blank project** to set up your own board, or pick a desk with predefined seats.
3. Give the project a goal and choose its working folder. For code changes, use a checkout of the intended repository.
4. Add an agent from **Agents** or use a seat provided by the desk. Check that its model is ready.
5. On the board, create a task with a clear result and a check that proves it. Start it yourself or use **Runs on its own**.

### Find what needs you

Use **Home** for the overall picture and **Inbox** for pending decisions. **My tasks** shows work that needs your involvement. **My agents’ work** shows work your agents are doing across projects. Open the project board to work on one project in detail.

## Projects and boards

### Set up the project

A business groups its projects and agents. A project has a goal, a board, chats and knowledge. Use **Project settings** for project rules, automation and review settings. The **Folders** area shows each computer's checkout. Choose or confirm the working folder on the computer that needs it.

### Move work through the board

- **Backlog** holds work that has not started or has been returned. Add prerequisites when a task must wait for another result.
- **In progress** shows active builds. Open the task for the agent's activity, approvals and results.
- **Review** holds work for a reviewer or for you. Inspect the change, evidence and checks before approving or sending it back.
- **Done** records finished work. For code work, Runtime keeps the completion evidence with the task.

For a standard board, turn **Runs on its own** off to start work manually. With it on, Runtime can start ready tasks when their prerequisites, assigned agents and computers are available. Boards with custom workflows use their configured steps and seats.

### Read a task that has stopped

Open the task and read its current reason. Typical causes are a prerequisite, a missing working folder, an unavailable agent, or a decision about scope or review. Act on the reason shown, then retry or resume from the task where appropriate.

## Agents and models

### Connect and configure an agent

Use **Settings → Models** to connect or choose a runtime and check its status. Use **Agents → New agent** to name an agent, choose a role and select its runtime and model. Give it instructions appropriate to the project and add it to the project's team or assign it to a task.

A seat describes the work an agent does. Builders implement changes and provide proof. Reviewers examine changes and checks. Sparky coordinates and offers actions for you to confirm.

### Choose the right access

For a chat with a working folder, **Ask first** limits work to that folder and asks you before expanding access. Give broader access only when the work requires it. Board work has its own task folder, allowed file scope and project permissions. Review an access request in context before accepting it.

In the desktop agent chat, choose **Preview** after setting a work folder. Pick an HTML file inside that folder. PerkOS opens the page with its local styles and scripts in a separate window. Close the preview when you finish.

When a model is unavailable, open **Settings → Models** and read the state shown by its runtime. Sign in with the runtime's own sign-in flow or choose another ready runtime.

For image questions, select the supported model under **Settings → Models** and choose **Download vision**. After the model starts with vision support, open the agent chat, select **Inspect image**, and choose a PNG. PerkOS analyzes it on this computer and shows the answer in the inspection panel. Choose **Inspect open preview** to inspect the HTML preview from this chat. Use **Ask agent to fix** to send the visual observations to the agent.

### Connect a client to the local inference API

On the desktop, choose an installed model under **Settings → Models**, then open **Local inference API** and press **Start API**. Select **Chat Completions**, **Responses**, or **Messages**. Copy the address and key into the client, enter the model ID shown in PerkOS, and choose **Test connection**. Clients using Chat Completions or Responses send the key as a bearer token. Clients using Messages can send it as `x-api-key`.

**Inference reservations** shows when this computer has reserved a slot for a local client or approved a linked Desk. For a linked Desk, check the computer fingerprint and choose one request or the standard eight when approving. Models shows the approved computer and its allowance. When the allowance is used, the provider frees the slot and the linked Desk can still check or release its reservation. Use **Revoke reservation** to end the reservation and keep the local API running.

The API serves text, streaming and function calls handled by the client. Send conversation history with each request. To cancel a stream, close the request in the client. **Stop API** closes the connection and invalidates its key. The endpoint is available to clients on the same computer.

### Create images and video from a task

Open **Settings → Models → Task media** on the computer that will build. To generate PNGs, select **Local image service** and enter the loopback address and model name of a running service that supports `POST /v1/images/generations` and returns `b64_json`. To render video, install `ffmpeg` and `ffprobe` on that computer, select **FFmpeg**, and save. Both engines are off until you enable them.

Use a builder that runs PerkOS task tools in a Git worktree. In the task prompt, describe the image or name an existing PNG. For video, specify a duration of 1 to 30 seconds, an optional WAV path, and timed captions. Give the task access to its inputs and the `media/` output paths. The builder writes the output and `recipe.json` under `media/` on the task branch. To repeat a render, use the recipe's inputs, duration and captions with a new output name.

Open the task in **Review** and select the media file to preview or download it and its recipe. For a linked computer, the task owner must be online and the link must allow reading that task. In the project chat, ask Sparky which media files are in Review for the task code.

## Sparky and decisions

### Choose the conversation

Talk to Sparky on **Home** for work across projects. Use a project's **Sparky** chat for its board, stalled tasks and decisions. The project chat is a place to discuss work with the team. An agent's individual chat is useful for a question or work scoped to that agent.

### Read a proposal

Give Sparky a task code, the outcome you want and any evidence it needs. When Sparky presents a proposal, read the actions before pressing **Do it**. Use **Inbox** when you need to find pending decisions again. Review and merge decisions depend on the project's settings and the permissions of the person or device.

## Review and releases

### Review a change

Open the task in **Review**. Inspect the change, the proof and the checks. Approve if the work meets the goal. Use **Send back** with the exact correction if the builder needs another attempt. Project settings determine who reviews and how pull requests are opened or merged.

If the work is on another computer, the owner must still be available for actions that require its checkout. A link has to allow the action, even if the change is visible from your laptop.

### Close work that landed separately

If a separate pull request replaced the work, give Sparky the affected task code, the full replacement link and why it replaces the attempt. A task in **Review** can use this path. A task held in **Backlog** needs a previous build attempt and an explicit replacement link. Press **Do it** on the proposal. Runtime checks that the replacement belongs to the task's repository and that its commit is in **main** before recording **Done**.

## Computers and devices

### Link a Runtime computer

Use **Nodes** to see online computers and the version each is running. Use **Nodes → Invite a computer**, then **Join a computer** on the receiving Runtime. Confirm the request and choose the link permissions and project access. To build on another node, add the project and choose that computer's folder. Review its agent and capacity settings before routing work there.

A memory hold can temporarily make a linked computer show zero builder slots. **Nodes** shows when capacity returns.

### Pair a browser, phone or agent

Use **Settings → Devices → Pair a device** for the browser or phone flow. For an agent on the receiving computer, use **Connect local agents**, choose a permission, and copy the invitation prompt. Access for another device depends on the reachability and permissions configured on the Runtime host.

Use **Device HTTPS** for browsers or reporters on other computers. The receiving host needs a private network address, a resolvable hostname and a trusted certificate for that name. Remove a pairing in **Settings → Devices** when you no longer want that device to connect.

## Knowledge and privacy

### Share durable context

Use the project's **Knowledge** area for rules, facts and lessons that should outlast a chat. Keep shared project guidance there so teammates can find it. Put details for one task in the task's description or notes.

Choose a note's privacy according to who should have access. Before forwarding a note, prompt, report or log, check its content for credentials and material that belongs to another project or person. Project and link permissions control what other computers can retrieve.

## Routines and listeners

### Run recurring work

Open **Routines** on the project to set a schedule for recurring work. Define the goal, when it runs and who handles the result. Review the project's readiness and the routine's status before relying on the schedule.

### React to an event

Open **Listeners** to configure an event source, such as an available webhook or mail connection. Use the settings and test controls offered by the listener. Read the run result to see whether the event produced the expected action. Pause the routine or listener from its own section if it should stop creating work.

## MCP and external agents

### Connect the client

On the receiving Runtime computer, open **Settings → Devices → Connect local agents**. Select the client and permission, then copy the invitation prompt. The client loads the Runtime coordinator and uses its pairing tool. The invitation has a time limit, and the device can be revoked from **Devices**.

### Discover what the connection can do

1. Refresh the client's tools after updating Runtime or the coordinator.
2. Call `overview` for the current state. Use `list_projects` and `board` to find the relevant project and task.
3. Use project, computer and agent IDs where requested. For a task, use its code or ID as allowed by the tool.
4. Use `support_help` to learn how to send feedback, then `support_report` and `support_my_reports` to send and track it.

A coordinator can act within its paired permissions. Approvals and merges stay with the person or with the project's configured workflow. Sign in to PerkOS in Runtime before pairing a local coordinator with **Coordinate** permission for Support. A coordinator paired before session reporting was added needs a new invitation after you sign in.

## Settings and activity

### Configure your installation

Open **Settings** for general preferences, models, voice, devices, themes and your account. **This computer** controls settings specific to this installation. Project settings live on the project so you can review the rules that apply to that board.

### Check health and use logs

Open **Activity → Health** for computer status, recurring failures and crash or update information. Use **Activity → Logs** to inspect events around a time, project or task. Export only the evidence needed to explain a problem. Include the Runtime version, the computer and the time when asking the team to investigate.

## Updates and recovery

### Verify an update

Use **Nodes** or open the Runtime update card in **Inbox**. Read the full target commit and select the computers you intend to update. Source installations that use signed releases check the release tag against their trusted signer file. After restart, the version at the bottom of the sidebar shows the active build and commit.

### Work through a problem

- If a computer is offline, check **Nodes** and the owner's Runtime before changing who owns its work.
- If a task is stuck, open its card to see its reason and check **Inbox** for an approval or scope decision.
- If the app or a window stopped responding, check **Activity → Health** and the relevant logs. Keep the version and time for follow-up.
- If an update rolls back, read the message in **Health** and keep the saved database backup available.

## System and deployment

### Choose how Runtime runs

The desktop app runs Runtime and opens a local window. To run a source installation without a window, use Node.js 24.22.1 or later with ML-KEM support. From the checkout, install dependencies with `npm ci`, build the app with `npm run build`, and start the service with `npm run serve`. The terminal prints the device pairing instructions. Use `help` there for available commands and `status` to check connections.

### Maintain a computer

Headless Runtime stores its data in `~/.perkos-agent/data`. The desktop uses `PerkOS Bot/data` under the system's app data directory. `PERKOS_DATA_DIR` overrides either location.

The web port defaults to `3170`. For **Device HTTPS**, turn on network access in **Devices**, then install `web-https.json`, `web-https-cert.pem` and `web-https-key.pem` in the Runtime data directory. The JSON specifies `hostname` and `address`. Use a private address assigned to the host and a hostname that resolves to that address and matches the certificate. Restart Runtime or toggle access, then pair at the HTTPS address shown in **Devices**. Restrict access to the TLS private key and manage the `update-signers` trust file through the Runtime administrator.

Before moving an installation, stop Runtime and back up its data directory and any separately configured knowledge folder. Protect the backup as you would the running installation. Keep project repositories and work folders backed up separately. Confirm the version, projects and device connections after moving or restoring Runtime.

## Support

### Set up a support project

Choose **Support Triage** from the Desk picker. Choose a regular folder outside any Git repository and assign a triage agent. In Admin, use this project as the destination for approved support summaries. Start a linked task when you are ready, then review the diagnosis, priority and proposed next action. The task keeps up to five submitted versions. **Accept delivery** confirms the version on screen and closes the task. Review customer communications in Admin.

### Send and follow a report

Sign in to PerkOS in Runtime, then open **Support** from your user menu. Choose **Bug** or **Improvement** and describe what happened, what you expected and the impact. A paired local coordinator can use `support_help` and `support_report`. An existing support invitation still works in the invited browser form.

Keep the report reference. In **My reports** or through `support_my_reports`, check whether it is **Received** or **Accepted**. The support team reviews the original report in **PerkOS Admin → Runtime Support**. A support worker receives the approved title, summary and destination project, then creates and links the task in Runtime.

In Admin, select the organization by its owner wallet and organization ID, then save the ID of its Runtime support project. The central intake organization is configured on the API server. Signed-in reporters use their PerkOS session. Issue a Task worker key for the agent that creates board tasks. The worker's Runtime coordinator must be paired with permission to create tasks in the destination project. Set its `PERKOS_SUPPORT_KEY` in the MCP client's environment. Use `support_pending_tasks` to find approved handoffs and `support_create_task` with the handoff ID to create and link the task. Use the same handoff ID if the link needs to be retried.
