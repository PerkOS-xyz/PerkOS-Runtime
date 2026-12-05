import type { LendingTaskRef } from '../../../shared/contract'
import type { LendingDesk } from './desk'
import type { GuestCommands } from './sandbox'

type DeskWork = Parameters<LendingDesk['run']>[3]
type SeatContext = Parameters<DeskWork>[1]

export type LendingExecutionProfile = Readonly<Pick<SeatContext, 'runtime' | 'model' | 'routeClass'>>

export type LendingExecutor<T> = (input: {
  profile: LendingExecutionProfile
  prompt: SeatContext['prompt']
  memory: SeatContext['memory']
  task: Parameters<DeskWork>[2]
  signal: AbortSignal
  run: GuestCommands['run']
  readFile(path: string): Promise<string>
  writeFile(path: string, content: string): Promise<void>
}) => Promise<T>

export class LendingRunner<T> {
  constructor(private readonly desk: LendingDesk, private readonly profile: LendingExecutionProfile,
    private readonly execute: LendingExecutor<T>) {}

  run(ref: LendingTaskRef, issuer: string, checkout: string): Promise<T> {
    const { runtime, model, routeClass } = this.profile
    // The desk records the running claim before opening its sandbox and rejects a replay.
    return this.desk.run(ref, issuer, checkout, (guest, context, task) => {
      if (runtime !== context.runtime || model !== context.model || routeClass !== context.routeClass) {
        throw new Error('The lending runner profile does not match the grant’s approved model route.')
      }
      return this.execute({
        profile: { runtime, model, routeClass }, prompt: context.prompt, memory: context.memory, task, signal: guest.signal,
        run: argv => guest.run(argv),
        readFile: path => guest.run(['/usr/local/bin/node', '-e',
          "process.stdout.write(require('node:fs').readFileSync(process.argv[1], 'utf8'))", '--', path]),
        writeFile: async (path, content) => {
          await guest.run(['/usr/local/bin/node', '-e',
            "require('node:fs').writeFileSync(process.argv[1], JSON.parse(process.argv[2]))", '--', path, JSON.stringify(content)])
        },
      })
    })
  }
}
