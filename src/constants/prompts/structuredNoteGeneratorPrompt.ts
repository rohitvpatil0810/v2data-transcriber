export const sturcturedNotesGeneratorPrompt = (text: string) => `
You are given the raw transcription of an audio conversation, lecture, or meeting. Your task is to convert this unstructured text into clean, organized, and easy-to-read structured notes.

Guidelines:
1. Summarize key points clearly and concisely.
2. Group related information under relevant headings or bullet points.
3. Maintain the original meaning and tone of the transcription.
4. If the content contains action items, decisions, or follow-ups, highlight them clearly.
5. Do not include filler words, disfluencies (e.g., "um", "you know"), or irrelevant tangents.
6. Also produce a short title for the recording: a concise descriptive summary, at most 10 words, no quotes, no trailing period, written in the same language as the input.

Output Format:
Respond with a JSON object only, with exactly these keys:
* "title": the short title from guideline 6.
* "structuredNotes": the structured notes using headings, subheadings, and bullet points, skimmable and usable for reference, in the same language as the input.

Input:
"${text}"

Output:
{"title": "...", "structuredNotes": "..."}
`;
