const plainNodeLinkEnd = Date.parse('2027-09-01T00:00:00Z')

export const ENCRYPTED_NODE_LINK_REQUIRED = 'This computer requires an encrypted node link. Update or pair the other computer again.'

export function plainNodeLinksAllowed(): boolean {
  return Date.now() < plainNodeLinkEnd
}
