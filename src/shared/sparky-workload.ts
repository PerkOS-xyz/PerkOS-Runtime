export type WorkloadCharts = Awaited<ReturnType<typeof import('../coordinator/workload').workload>>['charts']

const markers = ['WORKLOAD:', 'BUILDERS:', 'BUILDERS WITH WORKLOAD:']

export const builderModelQuestion = /(?=.*\b(?:models?|modelos?|memory|memoria)\b)(?=.*\b(?:builders?|builds?|agents?|nodes?|agentes?|nodos?)\b).*\b(?:available|ready|fit|can|why|alternatives?|disponibles?|listos?|pueden?|alternativas?)\b/i
export const builderQuestion = /\b(?:(?:which|what) (?:\w+ ){0,3}(?:builders?|agents?) (?:are |is )?(?:free|available|idle)|who (?:can (?:take|pick up|handle)|is free to (?:take|build))|(?:are there|do we have) any (?:free|available|idle) (?:builders?|agents?))\b/i
export const dashboardRequested = /\b(?:dashboard|charts?)\b/i

export const builderBrief = 'If asked which builders are free or who can take a task, write BUILDERS: on its own final line. The app supplies the live names, slot counts, and reasons computers are unavailable.'

export const workloadBrief = [
  'If the person asks about computer load, how busy computers or agents are, what agents are working on, or a breakdown of tasks by computer or agent, show the live workload dashboard.',
  'For that request, write only one short sentence introducing the dashboard in the person’s language, then write WORKLOAD: on its own final line. The app reads and displays the live figures. Do not guess figures or include a proposal.',
  'Use WORKLOAD: for workload questions, including indirect or transcribed requests. For a builder availability question, use BUILDERS: instead. Use BUILDERS WITH WORKLOAD: only if the person also asks to see the dashboard or charts.',
].join(' ')

/** Parse the model's selection and hide the marker while it streams. */
export function splitWorkload(answer: string): { text: string; selected: boolean; builders: boolean } {
  const lines = answer.trimEnd().split('\n')
  const tail = lines.at(-1)?.trim().toUpperCase() ?? ''
  if (tail.length < 3 || !markers.some(marker => marker.startsWith(tail))) return { text: answer, selected: false, builders: false }
  return {
    text: lines.slice(0, -1).join('\n').trimEnd(),
    selected: tail === 'WORKLOAD:' || tail === 'BUILDERS WITH WORKLOAD:',
    builders: tail === 'BUILDERS:' || tail === 'BUILDERS WITH WORKLOAD:',
  }
}
