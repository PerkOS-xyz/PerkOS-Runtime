import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from 'node:fs'
import type { KernelCloudReservationReceipt } from '../../shared/kernel-execution'
import { field } from './json'

const maxBytes = 2_048

/** Read an operator's archive selection only in the context of the exact retained reservation. */
export function readCloudTransferTask(file: string, receipt: KernelCloudReservationReceipt) {
  let fd: number | undefined
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    const info = fstatSync(fd)
    const named = lstatSync(file)
    if (!info.isFile() || !named.isFile() || named.ino !== info.ino || named.dev !== info.dev || info.size > maxBytes) return
    const bytes = Buffer.alloc(info.size + 1)
    let length = 0
    while (length < bytes.length) {
      const count = readSync(fd, bytes, length, bytes.length - length, length)
      if (count === 0) break
      length += count
    }
    if (length !== info.size) return
    const record: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, length)))
    if (typeof record !== 'object' || record === null || Array.isArray(record) || Object.keys(record).length !== 5
      || field(record, 'intentKey') !== receipt.intentKey || field(record, 'sourceReceiptId') !== receipt.sourceReceiptId
      || field(record, 'destinationReceiptId') !== receipt.receiptId) return
    const taskId = field(record, 'taskId')
    const taskRevision = field(record, 'taskRevision')
    if (typeof taskId === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/.test(taskId)
      && typeof taskRevision === 'number' && Number.isSafeInteger(taskRevision) && taskRevision > 0) {
      return { taskId, taskRevision }
    }
  } catch { // Missing or invalid operator evidence never exposes a task.
  } finally { if (fd !== undefined) closeSync(fd) }
}
