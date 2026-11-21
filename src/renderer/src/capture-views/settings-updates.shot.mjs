const ready = '[data-shot-ready] .settings-update-status'

export default ['waiting', 'current'].map(state => ({ name: `settings-updates-${state}`, component: 'ShotSettings', ready }))
