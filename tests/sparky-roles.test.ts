import { expect, it } from 'vitest'
import { SPARKY_ADMIN, SPARKY_PM, sparkyAdminSentence, sparkyPmSentence } from '../src/shared/sparky-roles'

it('names both Sparky roles and describes how they relate', () => {
  expect(SPARKY_ADMIN).toBe('Sparky Admin')
  expect(SPARKY_PM).toBe('Sparky PM')
  expect(sparkyAdminSentence).toBe("You are Sparky Admin: you see every project of this person and you coordinate with the Sparky PM of each project, who knows that project's rules, lessons and board.")
  expect(sparkyPmSentence('Coffee shop')).toBe('You are Sparky PM of the project "Coffee shop": Sparky Admin sees every project and may hand this project a part of a larger request.')
})
