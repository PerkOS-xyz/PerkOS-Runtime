# Operations Routine

Import [the Desk JSON](operations-routine.json) from **Projects → New project → Import Desk file**. Choose a regular folder outside Git. Seat the Operations investigator and Escalation writer, select **You** for Review, and turn off **The board runs on its own**. Start each task manually during the pilot.

For each case, use a fresh folder within the project for the case notes and the two output files. Add the approved input files before starting. Enter each output's path under **Files to deliver** so Review can show its delivery evidence.

1. **Investigate the anomaly.** Assign the Operations investigator. Name the case evidence and the output path in the task. Accept the Markdown memo after checking that its findings point to the evidence, unknowns are identified, and the proposed next check is clear.
2. **Draft the escalation.** Assign the Escalation writer and make this task wait for the investigation to reach Done. Give it the accepted memo's path and a separate output path. Accept the Markdown draft after checking the impact, evidence reference, urgency, suggested owner and decision requested.

For a dry run, record a synthetic report that a daily export produced 12 rows against 20 expected. Ask the investigator to separate that observed difference from the unknown cause. Ask the writer for a draft that proposes a reconciliation owner and asks whether to rerun the export. Leave sending the draft and acting on it to the person.

Review shows the output files named on the task. The second agent reads the first memo in the project folder after approval. Any scheduled run, remote transfer or live communication belongs to a later pilot.
