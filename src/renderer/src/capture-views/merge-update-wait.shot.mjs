export default [
  { name: 'home-merge-update-wait', component: 'ShotHome', query: { shot: 'home', mergeUpdateWait: 'true' }, ready: '[data-shot-ready] .home-dashboard [role="status"]' },
  { name: 'nodes-merge-update-wait', component: 'ShotNodes', query: { shot: 'nodes', mergeUpdateWait: 'true' }, ready: '[data-shot-ready] .computer [role="status"]' },
]
