import { sturcturedNotesGeneratorPrompt } from './constants/prompts/structuredNoteGeneratorPrompt';

export interface StructuredNotesResult {
	title: string;
	structuredNotes: string;
}

// Llama 4 Scout replaces @cf/meta/llama-3-8b-instruct, deprecated 2026-05-30
// (AiError 5028 on every call). Same prompt -> response shape, 131k context
// (up from ~8k), $0.27/M input and $0.85/M output tokens at time of writing.
// If Cloudflare deprecates this model too, swap this one constant.
const STRUCTURED_NOTES_MODEL = '@cf/meta/llama-4-scout-17b-16e-instruct';

// The model default max_tokens is 256, which truncates real notes mid-JSON
// and sends the parser down its fallback path. 8192 is ample for concise
// structured notes from even long transcripts.
const STRUCTURED_NOTES_MAX_TOKENS = 8192;

/**
 * Guided decoding constrains the model to valid JSON with exactly these
 * keys, so the title never has to be parsed out of free-form text.
 */
export const STRUCTURED_NOTES_SCHEMA = {
	type: 'object',
	properties: {
		title: { type: 'string' },
		structuredNotes: { type: 'string' },
	},
	required: ['title', 'structuredNotes'],
	additionalProperties: false,
} as const;

function cleanTitle(value: string): string {
	return value
		.trim()
		.replace(/\s+/g, ' ')
		.replace(/^["']+/, '')
		.replace(/["']+$/, '')
		.replace(/\.+$/, '')
		.trim();
}

function deriveTitleFromNotes(notes: string): string {
	const firstLine = notes
		.split('\n')
		.map((line) => line.trim())
		.find((line) => line.length > 0);
	if (!firstLine) return '';
	const cleaned = cleanTitle(firstLine.replace(/^#{1,6}\s*/, ''));
	if (cleaned.length <= 80) return cleaned;
	const cut = cleaned.slice(0, 80);
	const lastSpace = cut.lastIndexOf(' ');
	return (lastSpace > 40 ? cut.slice(0, lastSpace) : cut).trim();
}

function tryParseJsonString(content: string): string | null {
	const trimmed = content.replace(/\\$/, '');
	for (const candidate of [`"${trimmed}"`, `"${trimmed}`]) {
		try {
			return JSON.parse(candidate) as string;
		} catch {
			// Try the next candidate / manual unescape below.
		}
	}
	return trimmed
		.replace(/\\n/g, '\n')
		.replace(/\\r/g, '\r')
		.replace(/\\t/g, '\t')
		.replace(/\\"/g, '"')
		.replace(/\\\\/g, '\\');
}

/**
 * Recovers title/notes from a JSON response truncated at max_tokens
 * (unterminated strings), instead of storing the raw JSON as the notes.
 */
function salvageTruncatedJson(rawText: string): StructuredNotesResult | null {
	const titleMatch = rawText.match(/"title"\s*:\s*"((?:\\.|[^"])*)"/);
	const notesMatch = rawText.match(/"structuredNotes"\s*:\s*"([\s\S]*)$/);
	if (!notesMatch) return null;

	let notesContent = notesMatch[1].trim();
	if (notesContent.endsWith('"') && !notesContent.endsWith('\\"')) {
		notesContent = notesContent.slice(0, -1);
	}
	const notes = tryParseJsonString(notesContent);
	if (notes === null) return null;

	const parsedTitle = titleMatch ? tryParseJsonString(titleMatch[1]) : null;
	const title = cleanTitle(parsedTitle ?? '') || deriveTitleFromNotes(notes);
	return { title, structuredNotes: notes.trim() };
}

/**
 * Parses the model response into {title, structuredNotes}. With guided_json
 * the binding returns the parsed object directly; without it the response
 * is a JSON string. Accepts both shapes, salvages truncated JSON, and only
 * as a last resort derives a title from plain notes text.
 */
export function parseStructuredNotesResponse(raw: unknown): StructuredNotesResult {
	const rawLength =
		typeof raw === 'string' ? raw.length : (() => { try { return JSON.stringify(raw).length; } catch { return 0; } })();
	const finish = (result: StructuredNotesResult, outcome: string): StructuredNotesResult => {
		console.log(
			`structuredNotesGenerator: parseOutcome=${outcome} rawLength=${rawLength} ` +
				`titleLength=${result.title.length} notesLength=${result.structuredNotes.length}`,
		);
		return result;
	};

	// With guided_json the binding returns the parsed object directly;
	// without it the response is a JSON string. Accept both shapes.
	if (raw !== null && typeof raw === 'object') {
		const parsed = raw as Partial<Record<keyof StructuredNotesResult, unknown>>;
		if (typeof parsed.title === 'string' && typeof parsed.structuredNotes === 'string') {
			const title = cleanTitle(parsed.title) || deriveTitleFromNotes(parsed.structuredNotes);
			return finish({ title, structuredNotes: parsed.structuredNotes.trim() }, 'guided-object');
		}
	}

	const rawText = typeof raw === 'string' ? raw : '';
	const candidates = [rawText.trim()];
	const start = rawText.indexOf('{');
	const end = rawText.lastIndexOf('}');
	if (start >= 0 && end > start) candidates.push(rawText.slice(start, end + 1));

	for (const candidate of candidates) {
		try {
			const parsed = JSON.parse(candidate) as Partial<Record<keyof StructuredNotesResult, unknown>>;
			if (typeof parsed.title === 'string' && typeof parsed.structuredNotes === 'string') {
				const title = cleanTitle(parsed.title) || deriveTitleFromNotes(parsed.structuredNotes);
				return finish({ title, structuredNotes: parsed.structuredNotes.trim() }, 'json-string');
			}
		} catch {
			// Try the next candidate / salvage below.
		}
	}

	const salvaged = salvageTruncatedJson(rawText);
	if (salvaged) {
		return finish(salvaged, 'truncated-json-salvage');
	}

	const notes = rawText.trim();
	return finish({ title: deriveTitleFromNotes(notes), structuredNotes: notes }, 'plain-text-fallback');
}

/**
 * Generates a summarized title and structured notes from raw transcription
 * text as one guided-JSON model call.
 */
export async function generateStructuredNotes(text: string, env: Env): Promise<StructuredNotesResult> {
	const prompt = sturcturedNotesGeneratorPrompt(text);
	console.log(
		`structuredNotesGenerator: model=${STRUCTURED_NOTES_MODEL} transcriptChars=${text.length} promptChars=${prompt.length}`,
	);
	try {
		const response = await env.AI.run(STRUCTURED_NOTES_MODEL, {
			prompt,
			guided_json: STRUCTURED_NOTES_SCHEMA,
			max_tokens: STRUCTURED_NOTES_MAX_TOKENS,
		});
		console.log(
			`structuredNotesGenerator: responseType=${typeof response.response} ` +
				`responseLength=${typeof response.response === 'string' ? response.response.length : 'object'}`,
		);
		return parseStructuredNotesResponse(response.response);
	} catch (error) {
		console.log(`structuredNotesGenerator: model call failed: ${String(error)}`);
		throw new Error(`Failed to generate structured notes: ${error}`);
	}
}
