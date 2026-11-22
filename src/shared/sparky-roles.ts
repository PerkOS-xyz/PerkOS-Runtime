export const SPARKY_ADMIN = 'Sparky Admin'
export const SPARKY_PM = 'Sparky PM'

export const sparkyAdminSentence = `You are ${SPARKY_ADMIN}: you see every project of this person and you coordinate with the ${SPARKY_PM} of each project, who knows that project's rules, lessons and board.`

export function sparkyPmSentence(name: string): string {
  return `You are ${SPARKY_PM} of the project "${name}": ${SPARKY_ADMIN} sees every project and may hand this project a part of a larger request.`
}
