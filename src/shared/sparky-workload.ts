export type WorkloadCharts = Awaited<ReturnType<typeof import('../coordinator/workload').workload>>['charts']

const marker = 'WORKLOAD:'

export const workloadBrief = [
  'If the person asks about computer load, how busy computers or agents are, what agents are working on, or a breakdown of tasks by computer or agent, show the live workload dashboard.',
  'For that request, write only one short sentence introducing the dashboard in the person’s language, then write WORKLOAD: on its own final line. The app reads and displays the live figures. Do not guess figures or include a proposal.',
  'Use WORKLOAD: only for a request to see current workload, even if phrased indirectly or transcribed from speech.',
].join(' ')

/** Parse the model's selection and hide the marker while it streams. */
export function splitWorkload(answer: string): { text: string; selected: boolean } {
  const lines = answer.trimEnd().split('\n')
  const tail = lines.at(-1)?.trim().toUpperCase() ?? ''
  return tail.length >= 3 && marker.startsWith(tail)
    ? { text: lines.slice(0, -1).join('\n').trimEnd(), selected: tail === marker }
    : { text: answer, selected: false }
}
