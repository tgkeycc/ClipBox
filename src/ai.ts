const AI_MODEL = "@cf/meta/llama-4-scout-17b-16e-instruct" as const;

export interface AiAnalysisResult {
  title?: string;
  summary: string;
  ocr: string;
  tags: string[];
}

function uint8ToBase64(bytes: Uint8Array): string {
  const chunkSize = 0x8000;
  let binary = "";
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const chunk = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode(...chunk);
  }
  return btoa(binary);
}

function extractResponseText(raw: unknown): string {
  if (typeof raw === "string") return raw;
  if (raw && typeof raw === "object") {
    const obj = raw as Record<string, unknown>;
    if (typeof obj.response === "string") return obj.response;
    if (Array.isArray(obj.choices) && obj.choices[0]) {
      const choice = obj.choices[0] as { message?: { content?: string } };
      if (typeof choice.message?.content === "string") {
        return choice.message.content;
      }
    }
  }
  return "";
}

function parseAiJson(rawText: string): AiAnalysisResult | null {
  const trimmed = rawText
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();
  if (!trimmed) return null;

  const candidates = [trimmed];
  const braceStart = trimmed.indexOf("{");
  if (braceStart >= 0) {
    const slice = trimmed.slice(braceStart);
    candidates.push(slice, `${slice}}`, `${slice}"}`, `${slice}"]}`);
  }

  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate) as Record<string, unknown>;
      const title = typeof parsed.title === "string" ? parsed.title.trim().slice(0, 60) : undefined;
      const summary = typeof parsed.summary === "string" ? parsed.summary.trim().slice(0, 400) : "";
      const ocr = typeof parsed.ocr === "string" ? parsed.ocr.trim().slice(0, 1200) : "";
      const tags = Array.isArray(parsed.tags)
        ? parsed.tags
            .filter((t): t is string => typeof t === "string")
            .map((t) => t.replace(/^#+/, "").trim())
            .filter((t) => t.length > 0 && t.length <= 16)
            .slice(0, 4)
        : [];
      return { title, summary, ocr, tags };
    } catch {
      // try next candidate
    }
  }

  return {
    summary: trimmed.slice(0, 300),
    ocr: "",
    tags: [],
  };
}

export async function analyzeTextOrLinkWithAI(
  env: Env,
  input: { title: string; url: string | null; excerpt: string; note: string }
): Promise<AiAnalysisResult | null> {
  if (!env.AI) return null;

  const contentParts = [
    input.title ? `标题：${input.title}` : "",
    input.url ? `链接：${input.url}` : "",
    input.note ? `备注：${input.note}` : "",
    input.excerpt ? `正文节选：${input.excerpt.slice(0, 2200)}` : "",
  ]
    .filter(Boolean)
    .join("\n");

  if (!contentParts.trim()) return null;

  try {
    const res = await env.AI.run(AI_MODEL, {
      messages: [
        {
          role: "system",
          content:
            "你是个人知识收藏助手。请用简洁中文总结用户收藏的内容，并给出2到3个简短分类标签（如：AI、工具、效率、技术、设计、好物、教程、生活）。严格只输出一个 JSON 对象，不要 markdown 代码块，格式：{\"summary\":\"1-2句中文核心摘要\",\"tags\":[\"标签1\",\"标签2\"]}",
        },
        {
          role: "user",
          content: contentParts,
        },
      ],
      max_tokens: 512,
    });

    return parseAiJson(extractResponseText(res));
  } catch (err) {
    console.error(
      JSON.stringify({
        message: "ai_text_analysis_failed",
        error: err instanceof Error ? err.message : String(err),
      })
    );
    return null;
  }
}

export async function analyzeImageWithAI(
  env: Env,
  input: { bytes: Uint8Array; mime: string; title: string; note: string }
): Promise<AiAnalysisResult | null> {
  if (!env.AI) return null;

  try {
    const dataUrl = `data:${input.mime || "image/jpeg"};base64,${uint8ToBase64(input.bytes)}`;
    const prompt = [
      "请分析这张手机截图，完成三件事：",
      "1. 用简短中文概括截图主题作为 title（不超过18个字）。",
      "2. 用1-2句中文总结截图核心内容作为 summary。",
      "3. 提取截图中清晰可读的关键文字作为 ocr（若几乎没有文字则留空字符串）。",
      "4. 给出2到3个简短中文分类标签 tags。",
      "严格只输出一个 JSON 对象，不要 markdown 代码块，格式：{\"title\":\"...\",\"summary\":\"...\",\"ocr\":\"...\",\"tags\":[\"标签1\",\"标签2\"]}",
      input.note ? `用户备注：${input.note}` : "",
    ]
      .filter(Boolean)
      .join("\n");

    const res = await env.AI.run(AI_MODEL, {
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: prompt },
            { type: "image_url", image_url: { url: dataUrl } },
          ],
        },
      ] as unknown as Array<{ role: string; content: string }>,
      max_tokens: 700,
    });

    return parseAiJson(extractResponseText(res));
  } catch (err) {
    console.error(
      JSON.stringify({
        message: "ai_image_analysis_failed",
        error: err instanceof Error ? err.message : String(err),
      })
    );
    return null;
  }
}
