import { APICallError, RetryError, type streamText } from "ai";

function describeError(error: unknown): string {
	const cause = RetryError.isInstance(error) ? error.lastError : error;
	const isDev = process.env.NODE_ENV !== "production";

	// Provider messages can include account details, so production only gets codes
	if (APICallError.isInstance(cause)) {
		const data = cause.data as
			| { error?: { code?: string | null; type?: string | null } }
			| undefined;
		const details = [
			cause.statusCode && `HTTP ${cause.statusCode}`,
			data?.error?.code || data?.error?.type,
		]
			.filter(Boolean)
			.join(", ");
		const summary = `OpenAI request failed${details ? ` (${details})` : ""}`;
		return isDev ? `${summary}: ${cause.message}` : summary;
	}

	if (isDev) {
		return cause instanceof Error ? cause.message : JSON.stringify(cause);
	}
	return "Generation failed. Check the server logs for details.";
}

/**
 * Like `toTextStreamResponse()`, but waits for the first text before responding,
 * so that a failed model call becomes an error status instead of an empty 200.
 */
export async function toTextResponse(
	result: ReturnType<typeof streamText>,
): Promise<Response> {
	const parts = result.fullStream[Symbol.asyncIterator]();
	let finishReason = "unknown";

	async function nextText(): Promise<string | null> {
		while (true) {
			const { done, value } = await parts.next();
			if (done) return null;
			if (value.type === "error") throw value.error;
			if (value.type === "finish") finishReason = value.finishReason;
			if (value.type === "text-delta" && value.text) return value.text;
		}
	}

	let first: string | null;
	try {
		first = await nextText();
	} catch (error) {
		return Response.json({ error: describeError(error) }, { status: 502 });
	}

	if (first === null) {
		return Response.json(
			{ error: `The model returned no text (finish reason: ${finishReason})` },
			{ status: 502 },
		);
	}

	const encoder = new TextEncoder();
	const stream = new ReadableStream<Uint8Array>({
		start(controller) {
			controller.enqueue(encoder.encode(first));
		},
		async pull(controller) {
			// An error thrown here aborts the response, which the client reports
			const text = await nextText();
			if (text === null) controller.close();
			else controller.enqueue(encoder.encode(text));
		},
		async cancel() {
			await parts.return?.();
		},
	});

	return new Response(stream, {
		headers: { "Content-Type": "text/plain; charset=utf-8" },
	});
}
