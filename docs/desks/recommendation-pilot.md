# First-use Desk pilots

The automated fixture starts with a fresh temporary profile and only Sparky. It sends each objective through Home chat, exercises the wizard's setup, and records the first acceptance through Runtime. The fixture supplies deterministic model replies. It verifies the recommendation format, routing, permissions and outcomes without testing a model's judgment.

```sh
npx vitest run tests/desks-create.test.ts -t 'first-use recommendation'
npx vitest run tests/sparky-actions.test.ts tests/home-proposal.test.jsx tests/desk-wizard.test.jsx
```

To repeat the pilot as a person, launch the desktop app from a development checkout with its own temporary profile.

```sh
PERKOS_DATA_DIR="$(mktemp -d)" npm run dev
```

Start in Sparky on Home and describe one of these goals.

| Goal | Desk to evaluate | First accepted result |
|---|---|---|
| Triage a synthetic report about a blank bookings panel. | Support Triage in a regular folder outside Git. | A short diagnosis, priority and next action. |
| Inspect how a synthetic booking rule works and explain the evidence. | Development in a local Git checkout with no hosted remote. | An explanation naming the source file and booking rule. |

Ask what should come first if the same conversation raises both outcomes. An unresolved recommendation should open the picker with the choice left to the person. In setup, select a new agent that can use **Ask first**, add the first task and its acceptance criteria, and choose **Review with Sparky**. Check the objective, agent and access in the confirmation. Confirm in chat, open the task in Backlog, start it manually and approve its delivery in Review. The Development example is an inspection of existing files, so it can complete without publishing code.

Record the Desk and version, the recommendation and the first accepted task. In a build that shows Desk usage, check that the accepted first task counts once. Create and accept a second task to check that return use is recorded. The automated fixture uses local data and a stub model. A human pilot observes whether the recommendation and setup are clear with the model a person actually uses.
