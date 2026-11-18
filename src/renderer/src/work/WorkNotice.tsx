/** A notice above the top bar: at most two lines high, so a long reviewer note never pushes the bar or an open dialog down. The full text stays in the title. */
export function WorkNotice({ text, reason }: { text: string; reason?: string | undefined }) {
  return <div className="notice work-notice" role="status" title={reason === undefined ? text : `[${reason}] ${text}`}>{reason !== undefined && <><span className="option-tag">{reason}</span> </>}{text}</div>
}
