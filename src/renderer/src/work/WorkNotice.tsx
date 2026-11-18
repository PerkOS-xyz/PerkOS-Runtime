/** A notice above the top bar: at most two lines high, so a long reviewer note never pushes the bar or an open dialog down. The full text stays in the title. */
export function WorkNotice({ text }: { text: string }) {
  return <div className="notice work-notice" role="status" title={text}>{text}</div>
}
