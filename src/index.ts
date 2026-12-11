/**
 * deepgram-turn-grouper
 *
 * Turns a Deepgram pre-recorded response (diarization on) into clean speaker
 * turns: one turn per stretch of speech by one voice, instead of the tiny
 * fragments that word-level diarization tends to produce.
 */

export interface DeepgramWord {
  word?: string;
  punctuated_word?: string;
  start?: number;
  end?: number;
  speaker?: number | null;
  /** Accepted but never used to drop a speaker: low confidence alone is not ambiguity. */
  speaker_confidence?: number | null;
}

export interface DeepgramUtterance {
  transcript: string;
  start: number;
  end: number;
  speaker?: number | null;
  words?: DeepgramWord[];
}

export interface DeepgramSentence {
  text: string;
  start: number;
  end: number;
}

export interface DeepgramParagraph {
  speaker?: number | null;
  start: number;
  end: number;
  sentences: DeepgramSentence[];
}

export interface DeepgramAlternative {
  transcript?: string;
  words?: DeepgramWord[];
  paragraphs?: { paragraphs: DeepgramParagraph[] };
}

/** The parts of a Deepgram `/v1/listen` response that the grouper reads. */
export interface DeepgramResponse {
  metadata?: { duration?: number };
  results: {
    utterances?: DeepgramUtterance[];
    channels: { alternatives: DeepgramAlternative[] }[];
  };
}

export interface GroupTurnsOptions {
  /** Longest isolated speaker flip (in words) that can be absorbed. Default 3. */
  maxFlipWords?: number;
  /** Share of a sentence's words that must match the paragraph speaker. Default 0.8. */
  minAgreement?: number;
  /** Overlap in seconds above which two different voices make both turns unidentified. Default 0.15. */
  overlapSeconds?: number;
  /** Total audio duration in seconds; turns ending after it lose their timing. Defaults to `metadata.duration`. */
  durationSeconds?: number;
}

export interface SpeakerTurn {
  /** Stable id in order of first appearance (`voice-1`, `voice-2`), or `null` when unidentified. */
  speaker: string | null;
  /** Deepgram's numeric speaker id, or `null` when unidentified. */
  speakerIndex: number | null;
  text: string;
  startMs: number | null;
  endMs: number | null;
  /** True when the speaker could not be decided reliably. */
  unidentified: boolean;
}

type Unit = {
  group: number | null;
  words: DeepgramWord[];
  text: string;
  start: number;
  end: number;
};

type LabelledUnit = Unit & { labels: (number | null)[] };

type Piece = {
  speaker: number | null;
  ambiguous: boolean;
  text: string;
  start: number;
  end: number;
};

const wordText = (item: DeepgramWord) => item.punctuated_word ?? item.word ?? "";
const midpoint = (start: number, end: number) => (start + end) / 2;

function paragraphUnits(paragraphs: DeepgramParagraph[], words: DeepgramWord[]): Unit[] {
  const units: Unit[] = [];
  for (const paragraph of paragraphs) {
    for (const sentence of paragraph.sentences) {
      const inside = words.filter((candidate) => {
        const at = midpoint(
          candidate.start ?? 0,
          candidate.end ?? candidate.start ?? 0,
        );
        return at >= sentence.start - 0.01 && at <= sentence.end + 0.01;
      });
      units.push({
        group: paragraph.speaker ?? null,
        words: inside,
        text: sentence.text.trim(),
        start: sentence.start,
        end: sentence.end,
      });
    }
  }
  return units.filter((unit) => unit.text);
}

// Without paragraphs: split each utterance into runs of consecutive words that
// share a word-level speaker, so an utterance mixing two voices becomes one unit per voice.
function utteranceUnits(utterances: DeepgramUtterance[]): Unit[] {
  const units: Unit[] = [];
  for (const item of utterances) {
    const words = item.words ?? [];
    const timed = words.every(
      (candidate) =>
        candidate.start != null && candidate.end != null && wordText(candidate),
    );
    if (!words.length || !timed) {
      units.push({
        group: item.speaker ?? null,
        words: [],
        text: item.transcript.trim(),
        start: item.start,
        end: item.end,
      });
      continue;
    }
    let run: DeepgramWord[] = [];
    const flush = () => {
      if (!run.length) return;
      units.push({
        group: run[0]!.speaker ?? item.speaker ?? null,
        words: run,
        text: run.map(wordText).join(" ").trim(),
        start: run[0]!.start ?? item.start,
        end: run.at(-1)!.end ?? item.end,
      });
      run = [];
    };
    for (const candidate of words) {
      if (run.length && run[0]!.speaker !== candidate.speaker) flush();
      run.push(candidate);
    }
    flush();
  }
  return units.filter((unit) => unit.text);
}

// Word-level diarization sometimes flips a few words to another voice inside a
// sentence. A short isolated flip is absorbed into the surrounding voice only
// when the paragraph (or utterance) speaker agrees with that surrounding voice.
function smoothFlips(units: Unit[], maxFlipWords: number): LabelledUnit[] {
  const flat = units.flatMap((unit, index) =>
    unit.words.map((item) => ({ unit: index, speaker: item.speaker ?? null })),
  );
  for (let pass = 0; pass < 3; pass++) {
    const runs: { speaker: number | null; at: number[] }[] = [];
    flat.forEach((item, at) => {
      const last = runs.at(-1);
      if (last && last.speaker === item.speaker) last.at.push(at);
      else runs.push({ speaker: item.speaker, at: [at] });
    });
    let changed = false;
    for (let r = 1; r < runs.length - 1; r++) {
      const [before, flip, after] = [runs[r - 1]!, runs[r]!, runs[r + 1]!];
      if (
        before.speaker !== null &&
        before.speaker === after.speaker &&
        flip.speaker !== before.speaker &&
        flip.at.length <= maxFlipWords &&
        flip.at.every((at) => units[flat[at]!.unit]!.group === before.speaker)
      ) {
        for (const at of flip.at) flat[at]!.speaker = before.speaker;
        changed = true;
      }
    }
    if (!changed) break;
  }
  let at = 0;
  return units.map((unit) => ({
    ...unit,
    labels: unit.words.map(() => flat[at++]!.speaker),
  }));
}

// A unit keeps the paragraph speaker unless its words contradict it (or it has none).
function decideSpeaker(unit: LabelledUnit, minAgreement: number) {
  const labels = unit.labels;
  if (!labels.length) return { speaker: unit.group, ambiguous: unit.group === null };
  if (unit.group === null) {
    const counts = new Map<number, number>();
    for (const label of labels)
      if (label !== null) counts.set(label, (counts.get(label) ?? 0) + 1);
    if (counts.size !== 1) return { speaker: null, ambiguous: true };
    return { speaker: [...counts.keys()][0]!, ambiguous: false };
  }
  const agree = labels.filter((label) => label === unit.group).length / labels.length;
  return agree >= minAgreement
    ? { speaker: unit.group, ambiguous: false }
    : { speaker: null, ambiguous: true };
}

/**
 * Group a Deepgram diarized response into speaker turns.
 *
 * Uses Deepgram paragraphs (request `paragraphs=true`) when present, and falls
 * back to utterances split by word-level speaker otherwise.
 */
export function groupTurns(
  response: DeepgramResponse,
  options: GroupTurnsOptions = {},
): SpeakerTurn[] {
  const maxFlipWords = options.maxFlipWords ?? 3;
  const minAgreement = options.minAgreement ?? 0.8;
  const overlapSeconds = options.overlapSeconds ?? 0.15;
  const duration = options.durationSeconds ?? response.metadata?.duration;

  const alternative = response.results.channels[0]?.alternatives[0];
  const utterances = (response.results.utterances ?? []).filter((item) =>
    item.transcript.trim(),
  );
  const paragraphs = alternative?.paragraphs?.paragraphs ?? [];
  const words = alternative?.words ?? [];
  const units =
    paragraphs.length && words.length
      ? paragraphUnits(paragraphs, words)
      : utteranceUnits(utterances);

  const pieces: Piece[] = [];
  for (const unit of smoothFlips(units, maxFlipWords)) {
    const { speaker, ambiguous } = decideSpeaker(unit, minAgreement);
    const last = pieces.at(-1);
    if (
      last &&
      last.speaker === speaker &&
      last.ambiguous === ambiguous &&
      speaker !== null
    ) {
      last.text = `${last.text} ${unit.text}`.trim();
      last.end = unit.end;
    } else {
      pieces.push({ speaker, ambiguous, text: unit.text, start: unit.start, end: unit.end });
    }
  }

  // Two different voices overlapping in time for a substantial stretch make both turns ambiguous.
  // Compare against the speakers decided before this pass, so both sides of an overlap are marked.
  const decided = pieces.map((piece) => piece.speaker);
  pieces.forEach((piece, index) => {
    if (piece.speaker === null) return;
    const overlaps = pieces.some(
      (other, at) =>
        at !== index &&
        decided[at] !== null &&
        decided[at] !== decided[index] &&
        Math.min(piece.end, other.end) - Math.max(piece.start, other.start) > overlapSeconds,
    );
    if (overlaps) {
      piece.speaker = null;
      piece.ambiguous = true;
    }
  });

  const ids = new Map<number, string>();
  return pieces.map((piece) => {
    const hasTiming =
      piece.end > piece.start && (duration === undefined || piece.end <= duration + 0.5);
    let speaker: string | null = null;
    let speakerIndex: number | null = null;
    if (hasTiming && piece.speaker !== null && !piece.ambiguous) {
      speaker = ids.get(piece.speaker) ?? `voice-${ids.size + 1}`;
      ids.set(piece.speaker, speaker);
      speakerIndex = piece.speaker;
    }
    return {
      speaker,
      speakerIndex,
      text: piece.text,
      startMs: hasTiming ? Math.round(piece.start * 1000) : null,
      endMs: hasTiming ? Math.round(piece.end * 1000) : null,
      unidentified: speaker === null,
    };
  });
}

/** Plain transcript made of the turns, one per line. */
export function turnsToText(turns: SpeakerTurn[]): string {
  return turns.map((turn) => turn.text).join("\n");
}

// ---------------------------------------------------------------------------
// Role labels
// ---------------------------------------------------------------------------

export interface RoleLine {
  /** Voice id from `groupTurns` (`voice-1`, ...), or `null` if unidentified. */
  speaker: string | null;
  /** Role assigned to this line (for example by a classifier), if any. */
  role?: string | null;
}

export interface RoleLabelOptions {
  /** Display name for each role. Defaults to the role key itself. */
  names?: Record<string, string>;
  /** Roles confirmed for voices (for example by a human reviewer). They win over line roles. */
  assigned?: Record<string, string>;
  /** Label used when the role is missing. Default "Unknown". */
  unknown?: string;
}

/**
 * Role of each voice: a confirmed assignment wins; otherwise the role that
 * appears most often among that voice's lines.
 */
export function voiceRoles(
  lines: RoleLine[],
  assigned: Record<string, string> = {},
): Record<string, string> {
  const result: Record<string, string> = {};
  for (const speaker of new Set(lines.map((line) => line.speaker))) {
    if (!speaker) continue;
    const confirmed = assigned[speaker];
    if (confirmed && confirmed !== "unknown") {
      result[speaker] = confirmed;
      continue;
    }
    const counts = new Map<string, number>();
    for (const line of lines)
      if (line.speaker === speaker && line.role && line.role !== "unknown")
        counts.set(line.role, (counts.get(line.role) ?? 0) + 1);
    const top = [...counts].sort((a, b) => b[1] - a[1])[0];
    if (top) result[speaker] = top[0];
  }
  return result;
}

/**
 * Format a role label such as "Patient" or "Patient (2)".
 *
 * The number is added only when two or more voices share the role, and it is
 * the voice number (`voice-2` -> 2). A single line whose role disagrees with
 * its voice does not create a second numbered speaker.
 */
export function formatRoleLabel(
  role: string | null | undefined,
  speaker: string | null,
  roles: Record<string, string>,
  options: RoleLabelOptions = {},
): string {
  const unknown = options.unknown ?? "Unknown";
  const key = role ?? "unknown";
  const name = key === "unknown" ? unknown : (options.names?.[key] ?? key);
  const shared =
    role != null &&
    role !== "unknown" &&
    Object.values(roles).filter((value) => value === role).length > 1;
  if (!shared || !speaker) return name;
  const number = speaker.includes("-") ? speaker.split("-").at(-1) : speaker;
  return `${name} (${number})`;
}

/** Label every line with its role, numbering only roles shared by several voices. */
export function labelLines<T extends RoleLine & { text: string }>(
  lines: T[],
  options: RoleLabelOptions = {},
): (T & { label: string })[] {
  const roles = voiceRoles(lines, options.assigned);
  return lines.map((line) => ({
    ...line,
    label: formatRoleLabel(line.role ?? roles[line.speaker ?? ""], line.speaker, roles, options),
  }));
}
