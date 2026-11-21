import type { ChatMessage, RuntimeStatus } from '../../shared/contract'
import { sparkyProblem } from '../../shared/sparky-recovery'

export const signedOutModel: RuntimeStatus = {
  id: 'codex', label: 'Codex', where: 'Online', local: false, subscription: true, state: 'needs-setup',
  detail: 'Sign in to Codex on this computer.', models: ['gpt'], defaultModel: '',
  actions: [{ id: 'login', label: 'Sign in' }],
}

export const recoveryProblem = sparkyProblem(signedOutModel)
export const recoveryHistory: ChatMessage[] = [
  { id: 'request-demo', role: 'user', content: 'Add a task to check the board layout.', at: Date.now() - 1000 },
  { id: 'failure-demo', role: 'assistant', replyTo: 'request-demo', at: Date.now(),
    content: `I received your message. ${recoveryProblem.sentence} I kept it so I can try again.`,
    sparkyFailure: { ...recoveryProblem, runtime: signedOutModel.id, model: '' } },
]
