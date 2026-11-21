import { checkComposer } from './composer-check.mjs'

export default ['sparky', 'project'].flatMap(room =>
  ['300', '360', '480'].flatMap(width =>
    ['empty', 'draft'].map(state => ({
      name: `desk-composer-${room}-${width}-${state}`,
      component: 'ShotBoard',
      query: { shot: room === 'sparky' ? 'desk-sparky' : 'desk-project-chat', composerWidth: width },
      prepare: context => checkComposer(context, { room, width, state }),
    })),
  ),
)
