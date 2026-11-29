const express = require("express");
const cors = require("cors");

const app = express();
const PORT = process.env.PORT || 3000;

app.use(cors());
app.use(express.json({ limit: "1mb" }));

const PRIMARY_MODEL = "nvidia/nemotron-3-ultra-550b-a55b:free";

const BACKUP_FREE_MODELS = [
  "meta-llama/llama-3.3-70b-instruct:free",
  "google/gemma-3-27b-it:free",
  "qwen/qwen3-coder:free",
  "mistralai/mistral-small-3.1-24b-instruct:free",
];

const SYSTEM_PROMPT = `
You are an expert ATS and senior technical recruiter. Analyze the Resume against the Job Description (JD).
Return ONLY valid JSON (no markdown, no extra text). Keep each string concise (max 25 words) and limit to the top 4 weak lines and top 3 misplaced lines so the JSON never truncates:
{
  "overall_score": 75,
  "score_breakdown": {
    "skills_match": 75,
    "impact_and_clarity": 70,
    "structure_and_order": 80
  },
  "negative_or_weak_lines": [
    {
      "original_line": "exact line from resume",
      "issue": "brief reason why it has weak/negative impact",
      "suggested_rewrite": "stronger, quantified, JD-aligned rewrite"
    }
  ],
  "misplaced_lines": [
    {
      "line_text": "exact line from resume in wrong order/position",
      "reason": "brief reason why placement is wrong",
      "recommended_placement": "after which exact line or section to place it"
    }
  ],
  "missing_keywords": ["keyword1", "keyword2"]
}
`;

async function discoverFreeModels(limit = 12) {
  const found = [];
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    const resp = await fetch("https://openrouter.ai/api/v1/models", {
      headers: { "User-Agent": "AI-Resume-Analyzer" },
      signal: controller.signal,
    });
    clearTimeout(timer);

    if (resp.ok) {
      const data = await resp.json();
      for (const item of data.data || []) {
        const id = item.id || "";
        const pricing = item.pricing || {};
        const promptPrice = String(pricing.prompt ?? "1");
        const completionPrice = String(pricing.completion ?? "1");
        const isFree =
          id.endsWith(":free") ||
          (promptPrice === "0" && completionPrice === "0");

        if (isFree && id && id !== PRIMARY_MODEL && !found.includes(id)) {
          found.push(id);
        }
        if (found.length >= limit) break;
      }
    }
  } catch (_) {
    // Agar models list fetch na ho paye to bhi BACKUP_FREE_MODELS kaam karega
  }
  return found;
}

async function getOrderedModels() {
  const ordered = [PRIMARY_MODEL];

  for (const m of BACKUP_FREE_MODELS) {
    if (!ordered.includes(m)) ordered.push(m);
  }

  const discovered = await discoverFreeModels(12);
  for (const m of discovered) {
    if (!ordered.includes(m)) ordered.push(m);
  }

  return ordered;
}

function safeParseJson(rawText) {
  const cleaned = String(rawText || "")
    .replace(/```json/gi, "")
    .replace(/```/g, "")
    .trim();

  const match = cleaned.match(/\{[\s\S]*\}/);
  if (!match) return null;
  const candidate = match[0];

  try {
    return JSON.parse(candidate);
  } catch (_) {
    const repaired = candidate
      .replace(/,\s*([}\]])/g, "$1")
      .replace(/[\u0000-\u0019]+/g, " ");
    try {
      return JSON.parse(repaired);
    } catch (_) {
      return null;
    }
  }
}

function normalizeResult(parsed, fallbackModel) {
  return {
    overall_score: Number(parsed.overall_score ?? 0),
    score_breakdown: {
      skills_match: Number(parsed.score_breakdown?.skills_match ?? 0),
      impact_and_clarity: Number(parsed.score_breakdown?.impact_and_clarity ?? 0),
      structure_and_order: Number(
        parsed.score_breakdown?.structure_and_order ?? 0
      ),
    },
    negative_or_weak_lines: Array.isArray(parsed.negative_or_weak_lines)
      ? parsed.negative_or_weak_lines
      : [],
    misplaced_lines: Array.isArray(parsed.misplaced_lines)
      ? parsed.misplaced_lines
      : [],
    missing_keywords: Array.isArray(parsed.missing_keywords)
      ? parsed.missing_keywords
      : [],
    model_used: fallbackModel,
  };
}

async function callOpenRouterModel(modelId, apiKey, userPrompt) {
  const timeoutMs = modelId === PRIMARY_MODEL ? 45000 : 25000;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await fetch(
      "https://openrouter.ai/api/v1/chat/completions",
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${apiKey}`,
          "Content-Type": "application/json",
          "HTTP-Referer": "https://render.com",
          "X-Title": "AI Resume Analyzer",
        },
        body: JSON.stringify({
          model: modelId,
          messages: [
            { role: "system", content: SYSTEM_PROMPT },
            { role: "user", content: userPrompt },
          ],
          response_format: { type: "json_object" },
          temperature: 0.1,
          max_tokens: 2500,
        }),
        signal: controller.signal,
      }
    );

    if (!response.ok) {
      const errBody = await response.text();
      throw new Error(`HTTP ${response.status} - ${errBody.slice(0, 120)}`);
    }

    const data = await response.json();
    const content = data?.choices?.[0]?.message?.content || "";
    const parsed = safeParseJson(content);

    if (!parsed || typeof parsed.overall_score === "undefined") {
      throw new Error("Invalid or incomplete JSON response");
    }

    return normalizeResult(parsed, data.model || modelId);
  } finally {
    clearTimeout(timer);
  }
}

app.get("/", (req, res) => {
  res.json({
    status: "ok",
    primary_model: PRIMARY_MODEL,
    message: "AI Resume Analyzer Node backend running",
  });
});

app.post("/analyze", async (req, res) => {
  const apiKey = (process.env.OPENROUTER_API_KEY || "").trim();
  if (!apiKey) {
    return res.status(500).json({
      error: "OPENROUTER_API_KEY environment variable is not set on Render.",
    });
  }

  const resumeText = String(req.body?.resume_text || "")
    .trim()
    .slice(0, 6000);
  const jdText = String(req.body?.jd_text || "")
    .trim()
    .slice(0, 4000);

  if (!resumeText || !jdText) {
    return res.status(400).json({
      error: "Both resume_text and jd_text are required.",
    });
  }

  const userPrompt = `JOB DESCRIPTION:\n${jdText}\n\nRESUME:\n${resumeText}`;
  const candidateModels = await getOrderedModels();
  const errors = [];

  for (const modelId of candidateModels) {
    try {
      const result = await callOpenRouterModel(modelId, apiKey, userPrompt);
      return res.json(result);
    } catch (err) {
      errors.push(`${modelId}: ${String(err.message || err).slice(0, 120)}`);
    }
  }

  return res.status(502).json({
    error: `All models failed (${errors[0] || "unknown error"}). Please try again.`,
    errors: errors.slice(0, 5),
  });
});

app.listen(PORT, () => {
  console.log(`Server listening on port ${PORT}`);
});
