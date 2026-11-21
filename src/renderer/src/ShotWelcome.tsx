import { Welcome } from './welcome/Welcome'

export function ShotWelcome() {
  return (
    <div className="first-run" data-shot-ready>
      <Welcome phase="checking" duration={10000} running checks={[]} version="0.0.2" />
    </div>
  )
}
