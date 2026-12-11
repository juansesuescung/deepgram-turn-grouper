# deepgram-turn-grouper

Turn a Deepgram diarized transcript into clean speaker turns.

Zero runtime dependencies. TypeScript, ESM, Node.js 22.18+.

## The problem

With diarization enabled, Deepgram labels every word with a speaker. Building turns straight from those word labels looks reasonable, but on real conversations it breaks down in three ways:

- **Utterances cut sentences apart.** Deepgram's `utterances` can split a short exchange into pieces such as `"Thanks,"`, `"doctor."`, `"Nice"`. Each piece becomes its own turn.
- **Single words flip speaker.** Word-level diarization sometimes assigns one or two words in the middle of a sentence to the other voice, which splits one turn into three.
- **Low word confidence is mistaken for ambiguity.** Dropping the speaker whenever a word has low `speaker_confidence` leaves ordinary greetings marked as unidentified.

Deepgram also returns **paragraphs**, and each paragraph carries a speaker. Paragraphs follow sentence boundaries and agree closely with the word labels, which makes them a better unit for turns.

This library builds turns from paragraphs, merges consecutive turns from the same speaker, absorbs short isolated flips only when the paragraph speaker supports it, and marks a turn as unidentified only when there is a real contradiction or overlap.

## Install

The package is not published to npm yet. Install it from the repository:

```bash
npm install github:juansesuescung/deepgram-turn-grouper
```

## Usage

Request paragraphs from Deepgram:

```ts
const params = new URLSearchParams({
  model: "nova-3",
  diarize: "true",
  utterances: "true",
  paragraphs: "true",
});

const response = await fetch(`https://api.deepgram.com/v1/listen?${params}`, {
  method: "POST",
  headers: { authorization: `Token ${process.env.DEEPGRAM_API_KEY}`, "content-type": "audio/mpeg" },
  body: audio,
}).then((r) => r.json());
```

Then group the response:

```ts
import { groupTurns, labelLines } from "deepgram-turn-grouper";

const turns = groupTurns(response);

for (const turn of turns) {
  console.log(turn.speaker ?? "unidentified", turn.startMs, turn.text);
}
// voice-1 0     Thanks, doctor.
// voice-2 1000  Nice to meet you. Please, have a seat.
// voice-1 4200  Thank you.
```

Role labels, numbered only when two voices share a role:

```ts
const lines = [
  { speaker: "voice-1", role: "customer", text: "My order arrived damaged." },
  { speaker: "voice-2", role: "agent", text: "I'm sorry about that." },
];

labelLines(lines, { names: { customer: "Customer", agent: "Agent" } });
// [{ ..., label: "Customer" }, { ..., label: "Agent" }]
// With two customers confirmed: "Customer (1)", "Customer (2)".
```

## How turns are built

1. **Units.** If the response has paragraphs and words, each paragraph sentence is a unit, tagged with its paragraph's speaker. Words are matched to a sentence by their midpoint. Without paragraphs, each utterance is split into runs of consecutive words with the same word-level speaker.
2. **Short-flip absorption.** A run of at most 3 words (`maxFlipWords`) whose word speaker differs from the same speaker on both sides is reassigned to that surrounding speaker, but only if the unit's paragraph speaker also equals the surrounding speaker. Up to 3 passes.
3. **Speaker decision.** A unit keeps its paragraph speaker unless fewer than 80% (`minAgreement`) of its words agree with it; then it is unidentified. If the paragraph has no speaker, the unit takes the single word speaker present, or is unidentified if words disagree. Low `speaker_confidence` alone never removes a speaker.
4. **Merging.** Consecutive units with the same identified speaker become one turn.
5. **Overlap.** If two turns from different voices overlap in time by more than 0.15 s (`overlapSeconds`), both become unidentified.
6. **Ids.** Speakers are renamed `voice-1`, `voice-2`, ... in order of first appearance.

## API

### `groupTurns(response, options?): SpeakerTurn[]`

`response` is a Deepgram pre-recorded `/v1/listen` response (only `results.utterances`, `results.channels[0].alternatives[0].words` and `.paragraphs` are read).

| Option | Default | Meaning |
| --- | --- | --- |
| `maxFlipWords` | `3` | Longest isolated flip that can be absorbed. |
| `minAgreement` | `0.8` | Minimum share of words that must match the paragraph speaker. |
| `overlapSeconds` | `0.15` | Overlap above which two voices make both turns unidentified. |
| `durationSeconds` | `metadata.duration` | Turns ending after this lose their speaker and timing. |

`SpeakerTurn`:

| Field | Type | Meaning |
| --- | --- | --- |
| `speaker` | `string \| null` | `voice-N` in order of first appearance, or `null` if unidentified. |
| `speakerIndex` | `number \| null` | Deepgram's numeric speaker id. |
| `text` | `string` | Turn text. |
| `startMs`, `endMs` | `number \| null` | Timing in milliseconds, or `null` when timing is invalid. |
| `unidentified` | `boolean` | `true` when the speaker could not be decided reliably. |

### `turnsToText(turns): string`

Joins turn texts with newlines.

### `voiceRoles(lines, assigned?): Record<string, string>`

Role of each voice. A confirmed assignment in `assigned` wins; otherwise the role that appears most often among the voice's lines.

### `formatRoleLabel(role, speaker, roles, options?): string`

Returns the display name of `role` (from `options.names`), adding `(N)` only when two or more voices in `roles` share that role. `N` is the voice number.

### `labelLines(lines, options?): (line & { label })[]`

Labels every line using its own role, falling back to its voice's role. `options.assigned` passes confirmed roles; `options.unknown` sets the label for missing roles (default `"Unknown"`).

## Development

```bash
npm install
npm run build      # compiles src to build/
npm run typecheck  # checks src and test
npm test           # runs the tests with Node's built-in test runner
```

The tests use synthetic Deepgram-shaped responses built in the test file; no audio or API key is needed.

## License

[MIT](LICENSE) © 2026 Juan Sebastián Suescún Gil
