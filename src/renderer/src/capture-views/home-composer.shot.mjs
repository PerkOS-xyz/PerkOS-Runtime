import { checkComposer } from './composer-check.mjs'

export default ['420', '560', '900'].flatMap(width =>
  ['empty', 'draft', 'knowledge'].map(state => ({
    name: `home-composer-${width}-${state}`,
    component: 'ShotHome',
    query: { shot: 'home', composerWidth: width },
    prepare: context => checkComposer(context, { home: true, width, state }),
  })),
)
