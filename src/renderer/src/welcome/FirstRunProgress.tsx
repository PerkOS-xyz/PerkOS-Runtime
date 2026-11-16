import logoName from '../assets/logo-name.png'

/** The questions of the first run, in order: what to call the person, what to call this computer, how Sparky thinks. */
export const FIRST_RUN_STEPS = [1, 2, 3] as const

/**
 * The mark with the line under it, as on the welcome screen, in three stretches: one for each question of the
 * first run. The stretches of the questions already answered are full, and the open one is lit.
 */
export function FirstRunProgress({ step }: { step: (typeof FIRST_RUN_STEPS)[number] }) {
  return (
    <div className="asks-progress">
      <img src={logoName} alt="PerkOS" />
      <div className="asks-progress-line" role="progressbar" aria-label={`Setup, step ${step} of ${FIRST_RUN_STEPS.length}`} aria-valuemin={1} aria-valuemax={FIRST_RUN_STEPS.length} aria-valuenow={step} aria-valuetext={`Step ${step} of ${FIRST_RUN_STEPS.length}`}>
        {FIRST_RUN_STEPS.map(each => <i key={each} data-state={each < step ? 'done' : each === step ? 'open' : 'ahead'} />)}
      </div>
    </div>
  )
}
