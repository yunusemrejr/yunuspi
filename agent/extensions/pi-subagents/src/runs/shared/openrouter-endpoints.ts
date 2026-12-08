// Shared endpoint discovery for /provider and bounded session recovery.
// Only catalog metadata is requested; no prompts or inference probes are sent.
export interface Endpoint {
	tag: string;
	provider_name?: string;
	quantization?: string;
	context_length?: number;
	max_completion_tokens?: number;
	pricing?: Record<string, string>;
	status?: number;
	uptime_last_30m?: number;
	uptime_month?: number;
	latency_last_30m?: number | { p50?: number; p90?: number };
	throughput_last_30m?: number | { p50?: number; p90?: number };
	supports_tool_choice?: boolean;
	supported_parameters?: string[];
	max_prompt_tokens?: number;
}

export function endpointMetric(value: number | {p50?:number; p90?:number} | undefined): number | undefined {
 const n = typeof value === "object" && value ? value.p50 : value;
 return typeof n === "number" && Number.isFinite(n) && n >= 0 ? n : undefined;
}
export async function fetchEndpoints(modelId: string, signal?: AbortSignal, apiKey?: string): Promise<Endpoint[]> {
 if (!modelId || modelId.length > 512 || modelId.split("/").some(part => !part || part === "." || part === "..")) return [];
 const url = `https://openrouter.ai/api/v1/models/${modelId.split("/").map(encodeURIComponent).join("/")}/endpoints`;
 const requestSignal = signal ? AbortSignal.any([signal, AbortSignal.timeout(8000)]) : AbortSignal.timeout(8000);
 const request = (key?: string) => fetch(url, {
  signal: requestSignal,
  redirect: "error",
  ...(key ? { headers: { Authorization: `Bearer ${key}` } } : {}),
 });
 let response = await request(apiKey);
 if (apiKey && (response.status === 401 || response.status === 403)) response = await request();
 if (!response.ok) throw new Error(`endpoints fetch failed (HTTP ${response.status})`);
 const body = await response.json() as {data?:{id?:string;endpoints?:Endpoint[]}};
 if (body.data?.id && body.data.id !== modelId || !Array.isArray(body.data?.endpoints)) return [];
 return body.data.endpoints.slice(0,256).filter(e => e && typeof e.tag === "string" && e.tag.trim().length > 0 && e.tag.length <= 128 && !/[\u0000-\u001f\u007f]/u.test(e.tag) && (e.status ?? 0) === 0);
}
