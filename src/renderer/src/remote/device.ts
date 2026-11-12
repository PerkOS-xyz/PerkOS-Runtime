import { createContext, useContext } from 'react'

/**
 * True in the page a paired phone or browser loads from the computer, false in the computer's own window. Such a
 * device looks, talks to the agents and approves their work. Where the agents work and what a repository keeps
 * and sends are chosen at a computer, which refuses them to a device: the page shows them and offers no control.
 */
export const OnDevice = createContext(false)

/** Whether this page runs on a paired phone or browser. */
export const useOnDevice = (): boolean => useContext(OnDevice)
