/**
 * ask_user: the one way the main agent asks the person a question that has
 * options. It shows the question through the session's select dialog (terminal
 * and desktop app alike), recommended option first. When nobody answers within
 * PI_QUESTION_AUTO_S seconds (default 60, 0 = wait for ever) the recommended
 * option is taken and the model is told it is no approval for anything
 * irreversible or outward-facing. Without a UI (print, headless) the
 * recommended option is taken at once and the model is told that nobody was asked; a child agent,
 * which never waits for a person, is told it took the recommended option and
 * that this is no approval, without any time limit.
 */
import { Type } from "typebox";
import {
	askThroughDialog,
	autoAcceptedMessage,
	autoSeconds,
	DISMISSED_MESSAGE,
	childAcceptedMessage,
	DEFAULT_AUTO_SECONDS,
	MAX_DESCRIPTION_CHARS,
	MAX_LABEL_CHARS,
	MAX_OPTIONS,
	MAX_QUESTION_CHARS,
	MIN_OPTIONS,
	parseQuestion,
	unattendedMessage,
} from "./lib/ask-user.ts";

const DESCRIPTION =
	`Ask the user to choose between ${MIN_OPTIONS} and ${MAX_OPTIONS} options, only when their decision cannot be inferred and a wrong guess would be costly or hard to undo; otherwise decide and act. Put the option you recommend first; it is marked and is the one taken if the user does not answer within the time limit (${DEFAULT_AUTO_SECONDS} s by default). That automatic choice is not approval for anything irreversible or outward-facing.`;

export function registerAskUser(pi: any): void {
	const reply = (text: string, isError = false) => ({ ...(isError ? { isError: true } : {}), content: [{ type: "text", text }] });

	pi.registerTool({
		name: "ask_user",
		label: "Ask User",
		description: DESCRIPTION,
		// A dialog is a barrier: it never runs beside the edits or commands of the same response.
		executionMode: "sequential",
		parameters: Type.Object(
			{
				question: Type.String({ description: `The decision to make, in one or two sentences (at most ${MAX_QUESTION_CHARS} characters).` }),
				options: Type.Array(
					Type.Object(
						{
							label: Type.String({ description: `Short name of the option (at most ${MAX_LABEL_CHARS} characters).` }),
							description: Type.Optional(Type.String({ description: `What choosing it means (at most ${MAX_DESCRIPTION_CHARS} characters).` })),
						},
						{ additionalProperties: false },
					),
					{ minItems: MIN_OPTIONS, maxItems: MAX_OPTIONS, description: "The recommended option first." },
				),
			},
			{ additionalProperties: false },
		),
		async execute(_id: string, params: any, signal: AbortSignal | undefined, _update: unknown, ctx: any) {
			const asked = parseQuestion(params);
			if ("error" in asked) return reply(asked.error, true);
			const seconds = autoSeconds();
			const recommended = asked.options[0].label;
			if (process.env.PI_SUBAGENT_CHILD === "1") return { ...reply(childAcceptedMessage(recommended)), details: { outcome: "child", question: asked.question } };
			if (ctx?.hasUI === false || typeof ctx?.ui?.select !== "function") return { ...reply(unattendedMessage(recommended)), details: { outcome: "unattended", question: asked.question } };
			const text = await askThroughDialog(ctx.ui, asked, seconds, signal);
			const outcome = text === autoAcceptedMessage(seconds, recommended) ? "auto" : text === DISMISSED_MESSAGE ? "dismissed" : "chosen";
			return { ...reply(text), details: { outcome, question: asked.question } };
		},
	});
}

export default function askUserExtension(pi: any): void {
	registerAskUser(pi);
}
