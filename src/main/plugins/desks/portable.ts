import { randomBytes } from 'node:crypto'
import { constants } from 'node:fs'
import { open } from 'node:fs/promises'
import { parseDownloadedDesk, type Desk } from '../../../shared/desks'

const MAX_DESK_BYTES = 256 * 1024
const MAX_OPEN_IMPORTS = 24
const IMPORT_ID = /^local-import-[0-9a-f]{24}$/

export const isDeskImport = (id: string): boolean => IMPORT_ID.test(id)

export class PortableDesks {
  private readonly open = new Map<string, Desk>()

  async import(path: string): Promise<string> {
    const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK)
    try {
      const status = await file.stat()
      if (!status.isFile()) throw new Error('Choose a regular Desk JSON file.')
      if (status.size > MAX_DESK_BYTES) throw new Error('Choose a Desk JSON file under 256 KiB.')
      const data = Buffer.alloc(MAX_DESK_BYTES + 1)
      let size = 0
      while (size < data.length) {
        const { bytesRead } = await file.read(data, size, data.length - size, size)
        if (bytesRead === 0) break
        size += bytesRead
      }
      if (size > MAX_DESK_BYTES) throw new Error('Choose a Desk JSON file under 256 KiB.')
      const desk = parseDownloadedDesk(data.toString('utf8', 0, size))
      if (desk.tier !== 'public' || desk.repository || desk.release || desk.pluginsLock || desk.seats.some(seat => seat.uses?.length)) {
        throw new Error('Import a standalone Desk exported from PerkOS. Catalogue releases and plugin locks require their original distribution.')
      }
      const previewId = 'local-import-' + randomBytes(12).toString('hex')
      this.open.set(previewId, desk)
      if (this.open.size > MAX_OPEN_IMPORTS) {
        const oldest = this.open.keys().next()
        if (!oldest.done) this.open.delete(oldest.value)
      }
      return previewId
    } finally {
      await file.close()
    }
  }

  get(id: string): Desk {
    const desk = this.open.get(id)
    if (desk === undefined) throw new Error('Choose the Desk file again to reopen this preview.')
    return desk
  }
}
