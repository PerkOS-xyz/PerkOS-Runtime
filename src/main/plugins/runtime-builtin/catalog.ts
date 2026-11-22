/**
 * The local models this app can offer, and the rule that picks one for a
 * computer.
 *
 * The built-in runtime started with one small model for every computer with
 * 8 GB. A computer with more memory can run a far more capable one, so the
 * app looks at the computer and offers the largest model that fits, straight
 * from Hugging Face, with no other app installed.
 *
 * ## The pins
 *
 * Every model is one file at one commit of its repository, with its size and
 * SHA-256, so what is downloaded is exactly what was checked. The values
 * for Regular models were read from Hugging Face on 2026-11-13 and those
 * for Heretic and Uncensored models on 2026-11-21. The publishers list Apache 2.0.
 *
 * ## Offered only once it was seen to work
 *
 * A Regular model is offered to people only when `proven` is true: it was seen to
 * load and answer on the engine build this app pins. The others are listed
 * so the rule can be tested against them and so proving one is a one-word
 * change. A newer model can need a newer engine build than the pinned one.
 *
 * For the Regular models below, "seen to work" means: started by the pinned engine with the arguments
 * this app starts it with and a 65,536-token context, it loaded, answered in
 * the text the app reads, called a tool when asked to, and the computer did
 * not start swapping. Seen that way on an M2 Max with 96 GB:
 *
 * | Model               | File    | Loads in | Memory while running |
 * |---------------------|---------|----------|----------------------|
 * | Qwen3.5 4B          | 2.7 GB  | 3 s      | 5.3 GB               |
 * | GPT-OSS 20B         | 11.6 GB | 7 s      | 12.4 GB              |
 * | Qwen3-Coder 30B A3B | 18.6 GB | 13 s     | 20.9 GB              |
 *
 * That computer has memory to spare, so this shows each one works and what
 * it takes, not how it behaves on a computer where it only just fits.
 *
 * On 2026-11-22, all three Heretic and Uncensored files matched their pinned
 * sizes and SHA-256 hashes. On engine b11671 and an M4 Max with 36 GB, each
 * answered after reasoning and called a tool. With two 65,536-token slots,
 * the 27B abliterated loaded in 16 s at about 19 tokens/s (17.5 GiB resident)
 * and the 27B Uncensored in 10 s at about 20 tokens/s (22.8 GiB resident).
 * The 35B Uncensored exceeded the app's memory budget. With one 8,192-token
 * slot it loaded in 11 s and generated about 92 tokens/s, with long reasoning
 * before its answer. Its memory with the app's arguments was not measured.
 *
 * ## The rule
 *
 * 1. The budget is 60% of the computer's memory. The rest is for the system
 *    and the person's own apps. On Apple Silicon memory is shared with the
 *    GPU, so there is no separate video memory to look at.
 * 2. A model fits when its file plus a reserve is within the budget. The
 *    reserve covers the context and a few requests at once: 2 GB for a file
 *    under 16 GB, 3 GB for a larger one.
 * 3. The largest model that fits is the one offered. Any smaller one that
 *    fits can be chosen instead.
 * 4. On disk a model needs its own size plus 2 GB free. When the best one
 *    for the memory does not fit on disk, the next that does is offered, and
 *    the app says why.
 * 5. Nothing is downloaded by itself: the app offers, the person accepts.
 *
 * The file counts in GB as it is shown everywhere (1 GB = 1,000,000,000
 * bytes) and the memory in the 1024-based GB the system reports. That makes
 * the rule about 7% stricter than counting both the same way, on purpose:
 * the 60% comes from measurements on three computers with short contexts,
 * and it is a careful starting point, not a proven number.
 *
 * Larger models are offered on Apple Silicon only. Everywhere else the
 * engine builds this app pins run on the CPU, where only the small model is
 * worth offering.
 */

/** One model, pinned to a file at a commit. */
export interface LocalModel {
  /** The name the engine serves it under. */
  readonly id: string
  /** The name people see. */
  readonly label: string
  readonly section: 'regular' | 'heretic' | 'uncensored' | 'custom'
  /** The publisher's repository. */
  readonly source: string
  /** The model this variant was made from. */
  readonly base?: string
  /** The file's name on disk. */
  readonly file: string
  /** Where it is downloaded from: the file at the pinned commit. */
  readonly url: string
  readonly sha256: string
  readonly bytes: number
  /** True once it was seen to load and answer on the pinned engine. Only proven Regular models are offered. */
  readonly proven: boolean
  /**
   * True for a model that always reasons before it answers, whatever it is asked. Its reasoning is not shown, so
   * the answer starts a moment later: worth saying where the model is offered.
   */
  readonly thinks: boolean
  /**
   * The memory it was seen to take while running, in the GB a system reports, with the 65,536-token context
   * the app gives it on a computer with 16 GB or more. Absent until it is measured.
   */
  readonly usesGb?: number
}

const pinned = (id: string, label: string, repo: string, commit: string, file: string, bytes: number, sha256: string, details: { section?: LocalModel['section']; base?: string; proven?: boolean; thinks?: boolean; usesGb?: number } = {}): LocalModel => ({
  id, label, file, bytes, sha256, section: details.section ?? 'regular', source: repo,
  proven: details.proven ?? false, thinks: details.thinks ?? false,
  ...(details.base === undefined ? {} : { base: details.base }),
  ...(details.usesGb === undefined ? {} : { usesGb: details.usesGb }),
  url: `https://huggingface.co/${repo}/resolve/${commit}/${file}`,
})

/** Every model this app knows, smallest first. */
export const LOCAL_MODELS: readonly LocalModel[] = [
  pinned('qwen3.5-4b', 'Qwen3.5 4B', 'unsloth/Qwen3.5-4B-GGUF', 'e87f176479d0855a907a41277aca2f8ee7a09523', 'Qwen3.5-4B-Q4_K_M.gguf', 2740937888, '00fe7986ff5f6b463e62455821146049db6f9313603938a70800d1fb69ef11a4', { proven: true, usesGb: 5.3 }),
  pinned('qwen3.5-9b', 'Qwen3.5 9B', 'unsloth/Qwen3.5-9B-GGUF', '3885219b6810b007914f3a7950a8d1b469d598a5', 'Qwen3.5-9B-Q4_K_M.gguf', 5680522464, '03b74727a860a56338e042c4420bb3f04b2fec5734175f4cb9fa853daf52b7e8'),
  pinned('gemma-4-12b', 'Gemma 4 12B', 'unsloth/gemma-4-12b-it-GGUF', 'fc034cfff751157913579611efad8462ac1be606', 'gemma-4-12b-it-Q4_K_M.gguf', 7121861440, '0a270ec9fe6b34f4a0d33992b6135117b484ebc4766ab76b51d4ae8c457e4c42'),
  pinned('gpt-oss-20b', 'GPT-OSS 20B', 'unsloth/gpt-oss-20b-GGUF', 'd449b42d93e1c2c7bda5312f5c25c8fb91dfa9b4', 'gpt-oss-20b-Q4_K_M.gguf', 11624759488, 'c27536640e410032865dc68781d80a08b98f8db5e93575919af8ccc0568aeb4f', { proven: true, thinks: true, usesGb: 12.4 }),
  pinned('mistral-small-3.2-24b', 'Mistral Small 3.2 24B', 'unsloth/Mistral-Small-3.2-24B-Instruct-2506-GGUF', 'b750ec2299225e492f1bd27cab88a0a595fa848f', 'Mistral-Small-3.2-24B-Instruct-2506-Q4_K_M.gguf', 14333922848, 'a3cc56310807ed0d145eaf9f018ccda9ae7ad8edb41ec870aa2454b0d4700b3c'),
  pinned('qwen3.8-27b-abliterated', 'Qwen3.8 27B abliterated', 'huihui-ai/Huihui-Qwen3.8-27B-abliterated-GGUF', 'c4b90228246aef7ecc6cb2be9d80575a911a0f3a', 'Huihui-Qwen3.8-27B-abliterated-UD-DW-Q4_K_M.gguf', 16551316384, '0c7cfe3060493485bb9a6a51195897b0c1d347a49929206adb9a52170183ea03', { section: 'heretic', base: 'Qwen3.8 27B', proven: true, thinks: true, usesGb: 17.5 }),
  pinned('qwen3.8-27b', 'Qwen3.8 27B', 'unsloth/Qwen3.8-27B-GGUF', '4af51b3542f775b0a8e4b310bfb3f17e01c306c9', 'Qwen3.8-27B-UD-Q4_K_M.gguf', 16564259744, '1bce504dfecd84153666928a41d8a66706f0158d3a317bc5196b72819d7dc529'),
  pinned('qwen3.8-27b-uncensored', 'Qwen3.8 27B Uncensored', 'JonathanColetti/Qwen3.8-27B-Uncensored-GGUF', '45d0fc0ad6cfcf9eeee6008ddaea925536409b18', 'Qwen3.8-27B-Uncensored-Q4_K_M.gguf', 16810714528, '4c5e2db039e9325ac7724c8846c71356a24ad1cdfa28002d73ecb6be645f9675', { section: 'uncensored', base: 'Qwen3.8 27B', proven: true, thinks: true, usesGb: 22.8 }),
  pinned('gemma-4-26b-a4b', 'Gemma 4 26B A4B', 'unsloth/gemma-4-26B-A4B-it-GGUF', 'c099eb48e663fd284577b04978a94ffccb261841', 'gemma-4-26B-A4B-it-UD-Q4_K_M.gguf', 16947541728, 'f2c28b3dc4776931ac6f879e11f203dec637ea0f14267a86ec8f6165f63f293f'),
  pinned('qwen3-coder-30b-a3b', 'Qwen3-Coder 30B A3B', 'unsloth/Qwen3-Coder-30B-A3B-Instruct-GGUF', 'b17cb02dd882d5b6ab62fc777ad2995f19668350', 'Qwen3-Coder-30B-A3B-Instruct-Q4_K_M.gguf', 18556689568, 'fadc3e5f8d42bf7e894a785b05082e47daee4df26680389817e2093056f088ad', { proven: true, usesGb: 20.9 }),
  pinned('qwen3.6-35b-a3b-uncensored', 'Qwen3.6 35B A3B Uncensored', 'HauhauCS/Qwen3.6-35B-A3B-Uncensored-HauhauCS-Aggressive', 'f12a584fecbeb5f20001130d8ecd66c9327ae685', 'Qwen3.6-35B-A3B-Uncensored-HauhauCS-Aggressive-Q4_K_M.gguf', 21166758016, 'bbef58c37ce88820be9d98b6437f1cf4bac890c947bd55fc7b68e22098574231', { section: 'uncensored', base: 'Qwen3.6 35B A3B', proven: true, thinks: true }),
  pinned('qwen3.6-35b-a3b', 'Qwen3.6 35B A3B', 'unsloth/Qwen3.6-35B-A3B-GGUF', 'a483e9e6cbd595906af30beda3187c2663a1118c', 'Qwen3.6-35B-A3B-UD-Q4_K_M.gguf', 22134528992, 'ac0e2c1189e055faa36eff361580e79c5bd6f8e76bffb4ce547f167d53e31a61'),
]

/** The model every supported computer can run, and the only one offered off Apple Silicon. */
export const SMALLEST_MODEL = LOCAL_MODELS[0] as LocalModel

const GB = 1e9
const GIB = 1024 ** 3
/** How much of the computer's memory a local model may take. */
export const MEMORY_SHARE = 0.6
/** The least memory a computer needs to be offered any model. */
export const LEAST_MEMORY = 8 * GIB
/** Free disk a model needs beyond its own size. */
const DISK_MARGIN = 2 * GB

/** A model's size the way people read it: `2.7 GB`. */
export const sizeLabel = (model: LocalModel): string => `${(model.bytes / GB).toFixed(1)} GB`

/** What a model needs beyond its file, in GB: the context and a few requests at once. */
const reserveGb = (model: LocalModel): number => (model.bytes < 16 * GB ? 2 : 3)

/** Whether a model fits in a computer's memory, by the rule above. */
export function fitsMemory(model: LocalModel, memory: number): boolean {
  return model.bytes / GB + reserveGb(model) <= (memory / GIB) * MEMORY_SHARE
}

/** What the rule counts for a model, in GB: its file plus the reserve. For telling a person why one fits or not. */
export const neededGb = (model: LocalModel): number => model.bytes / GB + reserveGb(model)

/** The free disk a model still needs, in GB, when this many of its bytes are already there. */
export const diskNeededGb = (model: LocalModel, have = 0): number => (have >= model.bytes ? 0 : (model.bytes - have + DISK_MARGIN) / GB)

/**
 * Whether a model fits on a disk with this many bytes free. Unknown free space is not a reason to refuse.
 * @param have - bytes of the model already there: the whole file, or a download that was paused. They need no room again.
 */
export function fitsDisk(model: LocalModel, freeDisk: number | undefined, have = 0): boolean {
  if (freeDisk === undefined || have >= model.bytes) return true
  return model.bytes - have + DISK_MARGIN <= freeDisk
}

/** What the rule looks at. */
export interface Computer {
  platform: string
  arch: string
  /** Total memory, in bytes. */
  memory: number
  /** Free bytes where the models are kept, when it could be read. */
  freeDisk?: number
  /** The chip's name as the system gives it, such as "Apple M2 Max". For showing, never for the rule. */
  chip?: string
  /** Bytes of each model already on that disk, by model id. */
  have?: Readonly<Record<string, number>>
}

/** What the app offers a computer. */
export interface Offer {
  /** The model to offer first: the largest that fits. Absent when none does. */
  model?: LocalModel
  /** The smaller ones that fit too, largest first, for a person who prefers one. */
  smaller: LocalModel[]
  /** Why nothing is offered, or why the offer is smaller than the memory allows. For the person to read. */
  note?: string
}

/**
 * The models a computer can run, largest first. Its disk is not looked at:
 * a model that is already there needs none.
 * @param computer - its system and memory.
 * @param models - what to choose from. Defaults to proven Regular models.
 */
export function runsOn(computer: Computer, models: readonly LocalModel[] = LOCAL_MODELS.filter(model => model.section === 'regular' && model.proven)): LocalModel[] {
  if (computer.memory < LEAST_MEMORY) return []
  const appleSilicon = computer.platform === 'darwin' && computer.arch === 'arm64'
  // Off Apple Silicon the engine runs on the CPU: only the small model is worth offering there.
  return (appleSilicon ? models : models.filter(model => model.id === SMALLEST_MODEL.id))
    .filter(model => fitsMemory(model, computer.memory))
    .sort((one, other) => other.bytes - one.bytes)
}

/**
 * The model to offer a computer.
 * @param computer - its system, memory and free disk.
 * @param models - the catalog to choose proven Regular models from.
 */
export function offerFor(computer: Computer, models: readonly LocalModel[] = LOCAL_MODELS): Offer {
  if (computer.memory < LEAST_MEMORY) {
    return { smaller: [], note: `A local model needs at least 8 GB of memory; this computer has ${(computer.memory / GIB).toFixed(1)} GB.` }
  }
  const candidates = runsOn(computer, models.filter(model => model.section === 'regular' && model.proven))
  const onDisk = candidates.filter(model => fitsDisk(model, computer.freeDisk, computer.have?.[model.id]))
  const best = candidates[0]
  const [model, ...smaller] = onDisk
  if (model === undefined) {
    return {
      smaller: [],
      ...(best === undefined ? {} : { note: `There is not enough free disk for a local model: ${best.label} needs ${sizeLabel(best)} plus 2 GB free.` }),
    }
  }
  return {
    model,
    smaller,
    ...(best !== undefined && best.id !== model.id ? { note: `This computer has the memory for ${best.label} (${sizeLabel(best)}), but not the free disk. ${model.label} fits.` } : {}),
  }
}
