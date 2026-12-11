import assert from "node:assert/strict";
import { test } from "node:test";
import {
  formatRoleLabel,
  groupTurns,
  labelLines,
  turnsToText,
  voiceRoles,
  type DeepgramResponse,
  type DeepgramWord,
} from "../src/index.ts";

type WordSpec = [text: string, speaker: number | null, confidence?: number];
type SentenceSpec = { speaker: number | null; words: WordSpec[]; start?: number; end?: number };

/**
 * Builds a Deepgram-shaped response from sentences. Each sentence is a list of
 * [word, word speaker, word confidence]. Paragraphs group consecutive sentences
 * of the same paragraph speaker, as Deepgram does.
 */
function build(sentences: SentenceSpec[], withParagraphs = true, duration?: number): DeepgramResponse {
  const words: DeepgramWord[] = [];
  const list: { text: string; start: number; end: number; speaker: number | null; words: DeepgramWord[] }[] = [];
  let t = 0;
  for (const s of sentences) {
    const start = s.start ?? t;
    let cursor = start;
    const own: DeepgramWord[] = [];
    for (const [text, speaker, confidence] of s.words) {
      const w = { word: text.toLowerCase(), punctuated_word: text, start: cursor, end: cursor + 0.4, speaker, speaker_confidence: confidence ?? 0.9 };
      words.push(w);
      own.push(w);
      cursor += 0.4;
    }
    const end = s.end ?? cursor;
    list.push({ text: s.words.map((w) => w[0]).join(" "), start, end, speaker: s.speaker, words: own });
    t = end + 0.2;
  }
  const paragraphs: { speaker: number | null; start: number; end: number; sentences: { text: string; start: number; end: number }[] }[] = [];
  for (const s of list) {
    const last = paragraphs.at(-1);
    const sentence = { text: s.text, start: s.start, end: s.end };
    if (last && last.speaker === s.speaker) {
      last.sentences.push(sentence);
      last.end = s.end;
    } else paragraphs.push({ speaker: s.speaker, start: s.start, end: s.end, sentences: [sentence] });
  }
  return {
    metadata: { duration: duration ?? t + 1 },
    results: {
      utterances: list.map((s) => ({ transcript: s.text, start: s.start, end: s.end, speaker: s.speaker, words: s.words })),
      channels: [{ alternatives: [{ transcript: list.map((s) => s.text).join(" "), words, ...(withParagraphs ? { paragraphs: { paragraphs } } : {}) }] }],
    },
  };
}

const shape = (response: DeepgramResponse, options = {}) =>
  groupTurns(response, options).map((turn) => [turn.speaker, turn.text]);

const flat = (s: string) => s.split(/\s+/).filter(Boolean).join(" ");

test("paragraph grouping: consecutive sentences of one speaker become a single turn", () => {
  const response = build([
    { speaker: 1, words: [["Thanks,", 1, 0.3], ["doctor.", 1, 0.4]] },
    { speaker: 0, words: [["Nice", 0, 0.3]] },
    { speaker: 0, words: [["to", 0], ["meet", 0], ["you.", 0], ["Please,", 0], ["have", 0], ["a", 0], ["seat.", 0]] },
    { speaker: 1, words: [["Thank", 1], ["you.", 1]] },
  ]);
  const turns = groupTurns(response);
  assert.deepEqual(
    turns.map((t) => [t.speaker, t.text]),
    [
      ["voice-1", "Thanks, doctor."],
      ["voice-2", "Nice to meet you. Please, have a seat."],
      ["voice-1", "Thank you."],
    ],
  );
  assert.deepEqual(turns.map((t) => t.speakerIndex), [1, 0, 1]);
  assert.ok(turns.every((t) => !t.unidentified));
  assert.equal(turns[1]!.startMs, 1000);
});

test("paragraph grouping: every word is kept, in order", () => {
  const response = build([
    { speaker: 0, words: [["Buenos", 0], ["días,", 0], ["¿cómo", 0], ["sigue?", 0]] },
    { speaker: 1, words: [["Mejor,", 1], ["gracias.", 1]] },
    { speaker: 0, words: [["Me", 0], ["alegra.", 0]] },
  ]);
  const turns = groupTurns(response);
  assert.equal(turns.length, 3);
  assert.equal(
    flat(turns.map((t) => t.text).join(" ")),
    flat(response.results.channels[0]!.alternatives[0]!.transcript!),
  );
  assert.equal(turnsToText(turns).split("\n").length, 3);
});

test("low per-word confidence alone never makes a turn unidentified", () => {
  const response = build([
    { speaker: 0, words: [["Good", 0, 0.2], ["morning.", 0, 0.31]] },
    { speaker: 1, words: [["Hello.", 1, 0.25]] },
  ]);
  assert.deepEqual(shape(response), [
    ["voice-1", "Good morning."],
    ["voice-2", "Hello."],
  ]);
});

test("short flip (<= 3 words) is absorbed when the paragraph speaker agrees with the surrounding voice", () => {
  const response = build([
    { speaker: 0, words: [["Good", 0], ["morning,", 0], ["what", 0], ["brings", 1], ["you", 0], ["in", 0], ["today?", 0]] },
    { speaker: 1, words: [["My", 1], ["back", 1], ["hurts.", 1]] },
  ]);
  assert.deepEqual(shape(response), [
    ["voice-1", "Good morning, what brings you in today?"],
    ["voice-2", "My back hurts."],
  ]);
});

test("a three-word flip is absorbed, a four-word flip is not", () => {
  const three = build([
    { speaker: 0, words: [["Let", 0], ["me", 0], ["check", 1], ["the", 1], ["results", 1], ["first.", 0]] },
  ]);
  assert.deepEqual(shape(three), [["voice-1", "Let me check the results first."]]);

  const four = build([
    { speaker: 0, words: [["Let", 0], ["me", 0], ["check", 1], ["the", 1], ["lab", 1], ["results", 1], ["first.", 0]] },
  ]);
  const turns = groupTurns(four);
  assert.equal(turns.length, 1);
  assert.equal(turns[0]!.speaker, null, "too many contradicting words: unidentified, not silently absorbed");
});

test("maxFlipWords option changes the absorption threshold", () => {
  const four = build([
    { speaker: 0, words: [["Let", 0], ["me", 0], ["check", 1], ["the", 1], ["lab", 1], ["results", 1], ["first.", 0], ["Please.", 0]] },
  ]);
  assert.equal(groupTurns(four, { maxFlipWords: 4 })[0]!.speaker, "voice-1");
});

test("short flip is not absorbed when the paragraph speaker does not back the surrounding voice", () => {
  const response = build([
    { speaker: 1, words: [["Good", 0], ["morning,", 0], ["what", 0], ["brings", 1], ["you", 0], ["in", 0], ["today?", 0]] },
  ]);
  const turns = groupTurns(response);
  assert.ok(turns.some((t) => t.speaker === null && t.unidentified));
});

test("a sentence whose words contradict the paragraph speaker stays unidentified", () => {
  const response = build([
    { speaker: 0, words: [["One", 1], ["two", 1], ["three", 1], ["four", 0], ["five.", 1]] },
    { speaker: 1, words: [["Six", 1], ["seven", 1], ["eight", 1], ["nine.", 1]] },
  ]);
  const turns = groupTurns(response);
  assert.equal(turns[0]!.speaker, null);
  assert.equal(turns[0]!.unidentified, true);
  assert.equal(turns[1]!.speaker, "voice-1");
});

test("a small disagreement below 20% keeps the paragraph speaker", () => {
  const response = build([
    { speaker: 0, words: [["One", 0], ["two", 0], ["three", 0], ["four", 0], ["five", 0], ["six.", 1]] },
  ]);
  // The trailing word is at the edge, not an isolated flip, and 5/6 agree.
  assert.deepEqual(shape(response), [["voice-1", "One two three four five six."]]);
});

test("overlapping speech from two different voices makes both turns unidentified", () => {
  const response = build([
    { speaker: 0, words: [["I", 0], ["think", 0], ["we", 0], ["should", 0]], start: 0, end: 2.0 },
    { speaker: 1, words: [["No,", 1], ["wait", 1], ["a", 1], ["second.", 1]], start: 1.5, end: 3.0 },
    { speaker: 0, words: [["Sorry,", 0], ["go", 0], ["ahead.", 0]], start: 3.4, end: 4.6 },
  ]);
  const turns = groupTurns(response);
  assert.deepEqual(turns.map((t) => t.speaker), [null, null, "voice-1"]);
  assert.deepEqual(turns.map((t) => t.unidentified), [true, true, false]);
});

test("a tiny overlap (<= 0.15 s) at a speaker change is not treated as crosstalk", () => {
  const response = build([
    { speaker: 0, words: [["See", 0], ["you", 0], ["soon.", 0]], start: 0, end: 1.2 },
    { speaker: 1, words: [["Bye.", 1]], start: 1.1, end: 1.6 },
  ]);
  assert.deepEqual(shape(response), [
    ["voice-1", "See you soon."],
    ["voice-2", "Bye."],
  ]);
});

test("without paragraphs, turns are built from word speakers and merged", () => {
  const response = build(
    [
      { speaker: 0, words: [["Thanks,", 0, 0.3], ["doctor.", 0, 0.4]] },
      { speaker: 1, words: [["Nice", 1, 0.3]] },
      { speaker: 1, words: [["to", 1], ["meet", 1], ["you.", 1]] },
    ],
    false,
  );
  assert.deepEqual(shape(response), [
    ["voice-1", "Thanks, doctor."],
    ["voice-2", "Nice to meet you."],
  ]);
});

test("without paragraphs, an utterance that mixes two voices is split by word speaker", () => {
  const response = build(
    [
      {
        speaker: 0,
        words: [["How", 0], ["are", 0], ["you?", 0], ["Fine,", 1], ["thanks.", 1]],
      },
    ],
    false,
  );
  assert.deepEqual(shape(response), [
    ["voice-1", "How are you?"],
    ["voice-2", "Fine, thanks."],
  ]);
});

test("utterances without word timings fall back to the utterance speaker", () => {
  const response: DeepgramResponse = {
    metadata: { duration: 5 },
    results: {
      utterances: [
        { transcript: "Hello there.", start: 0, end: 1, speaker: 0 },
        { transcript: "Hi.", start: 1.2, end: 1.6, speaker: 1 },
      ],
      channels: [{ alternatives: [{ transcript: "Hello there. Hi." }] }],
    },
  };
  assert.deepEqual(shape(response), [
    ["voice-1", "Hello there."],
    ["voice-2", "Hi."],
  ]);
});

test("an empty response yields no turns", () => {
  assert.deepEqual(groupTurns({ results: { channels: [{ alternatives: [{ transcript: "" }] }] } }), []);
});

// Role labels -----------------------------------------------------------------

const names = { patient: "Patient", clinician: "Clinician", caregiver: "Caregiver" };

const twoVoices = [
  { speaker: "voice-2", role: "clinician", text: "Good morning, what brings you in?" },
  { speaker: "voice-1", role: "patient", text: "My back has been hurting for three months." },
  { speaker: "voice-2", role: "clinician", text: "On exam I see lumbar muscle tightness." },
  { speaker: "voice-1", role: "patient", text: "I take losartan every day." },
];

test("role label has no number when only one voice has that role", () => {
  const labelled = labelLines(twoVoices, { names });
  assert.deepEqual(labelled.map((l) => l.label), ["Clinician", "Patient", "Clinician", "Patient"]);
});

test("a stray line given the other role does not add a number", () => {
  const rows = [...twoVoices, { speaker: "voice-2", role: "patient", text: "Thirty-five years old." }];
  const labelled = labelLines(rows, { names });
  assert.equal(labelled.at(-1)!.label, "Patient");
  assert.ok(labelled.every((l) => !/\(\d\)/.test(l.label)));
});

test("the number appears only when two voices share a role", () => {
  const rows = [
    { speaker: "voice-3", role: "clinician", text: "Good morning, what brings you in?" },
    { speaker: "voice-1", role: "patient", text: "My back has been hurting for three months." },
    { speaker: "voice-2", role: "patient", text: "He takes losartan every day." },
    { speaker: "voice-1", role: "patient", text: "I have had high blood pressure for five years." },
    { speaker: "voice-2", role: "patient", text: "My mother has diabetes." },
  ];
  const assigned = { "voice-1": "patient", "voice-2": "patient", "voice-3": "clinician" };
  const labelled = labelLines(rows, { names, assigned });
  assert.deepEqual(labelled.map((l) => l.label), [
    "Clinician",
    "Patient (1)",
    "Patient (2)",
    "Patient (1)",
    "Patient (2)",
  ]);
});

test("voiceRoles: a confirmed assignment wins over the majority of line roles", () => {
  const rows = [
    { speaker: "voice-1", role: "patient" },
    { speaker: "voice-1", role: "patient" },
    { speaker: "voice-2", role: "clinician" },
  ];
  assert.deepEqual(voiceRoles(rows), { "voice-1": "patient", "voice-2": "clinician" });
  assert.deepEqual(voiceRoles(rows, { "voice-1": "caregiver" }), { "voice-1": "caregiver", "voice-2": "clinician" });
});

test("formatRoleLabel: missing role uses the unknown label, unidentified speakers are never numbered", () => {
  const roles = { "voice-1": "patient", "voice-2": "patient" };
  assert.equal(formatRoleLabel(null, "voice-1", roles, { names, unknown: "Unidentified" }), "Unidentified");
  assert.equal(formatRoleLabel("patient", null, roles, { names }), "Patient");
  assert.equal(formatRoleLabel("caregiver", "voice-3", roles, { names: { caregiver: "Acudiente" } }), "Acudiente");
});
