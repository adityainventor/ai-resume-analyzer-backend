const express = require("express");
const cors = require("cors");

const app = express();
const PORT = process.env.PORT || 3000;

app.use(cors());
app.use(express.json({ limit: "1mb" }));

const SYSTEM_PROMPT = `
You are an expert ATS and senior technical recruiter. Analyze the given Resume against the Job Description (JD).
Return ONLY valid JSON with this exact structure (no markdown, no code fences, no extra text, and escape any double quotes inside string values):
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
      "issue": "why this has a negative or weak impact",
      "suggested_rewrite": "stronger, quantified, JD-aligned version"
    }
  ],
  "misplaced_lines": [
    {
      "line_text": "exact line from resume that is good but in the wrong order/position",
      "reason": "why it does not fit at its current position",
      "recommended_placement": "specify after which exact line or section it should be placed"
    }
  ],
  "missing_keywords": ["keyword1", "keyword2"]
}
`;

// Fast & reliable free routes first, then live fallback
const PRIORITY_FREE_MODELS = [
  "openrouter/free",
  "nvidia/nemotron-3-ultra-550b-a55b:free",
  "meta-llama/llama-3.3-70b-instruct:free",
  "google/gemma-3-27b-it:free",
  "qwen/qwen3-coder:free",
  "mistralai/mistral-small-3.1-24b-instruct:free",
];

async function getCandidateModels() {
  const list = [...PRIORITY_FREE_MODELS];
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
        if (id.endsWith(":free") && !list.includes(id)) {
          list.push(id);
        }
        if (list.length >= 12) break;
      }
    }
  } catch (_) {}
  return list;
}

function safeParseJson(rawText) {
  let cleaned = String(rawText || "")
    .replace(/```json/gi, "")
    .replace(/```/g, "")
    .trim();

  const match = cleaned.match(/\{[\s\S]*\}/);
  if (!match) return null;
  let candidate = match[0];

  try {
    return JSON.parse(candidate);
  } catch (_) {
    // Fix common LLM JSON glitches (trailing commas & raw control newlines)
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

app.get("/", (req, res) => {
  res.json({ status: "ok", message: "AI Resume Analyzer Node backend running" });
});

app.post("/analyze", async (req, res) => {
  const apiKey = (process.env.OPENROUTER_API_KEY || "").trim();
  if (!apiKey) {
    return res.status(500).json({
      error: "OPENROUTER_API_KEY environment variable is not set on Render.",
    });
  }

  const resumeText = String(req.body?.resume_text || "").trim();
  const jdText = String(req.body?.jd_text || "").trim();

  if (!resumeText || !jdText) {
    return res.status(400).json({
      error: "Both resume_text and jd_text are required.",
    });
  }

  const candidateModels = await getCandidateModels();
  const userPrompt = `JOB DESCRIPTION:\n${jdText}\n\nRESUME:\n${resumeText}`;
  const errors = [];

  for (const modelId of candidateModels) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 20000);

      const response = await fetch("https://openrouter.ai/api/v1/chat/completions", {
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
          max_tokens: 1200,
        }),
        signal: controller.signal,
      });

      clearTimeout(timer);

      if (!response.ok) {
        const errBody = await response.text();
        errors.push(`${modelId}: HTTP ${response.status} - ${errBody.slice(0, 100)}`);
        continue;
      }

      const data = await response.json();
      const content = data?.choices?.[0]?.message?.content || "";
      const parsed = safeParseJson(content);

      if (parsed && typeof parsed.overall_score !== "undefined") {
        return res.json({
          overall_score: Number(parsed.overall_score ?? 0),
          score_breakdown: {
            skills_match: Number(parsed.score_breakdown?.skills_match ?? 0),
            impact_and_clarity: Number(parsed.score_breakdown?.impact_and_clarity ?? 0),
            structure_and_order: Number(parsed.score_breakdown?.structure_and_order ?? 0),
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
          model_used: data.model || modelId,
        });
      }

      errors.push(`${modelId}: invalid JSON format`);
    } catch (err) {
      errors.push(`${modelId}: ${String(err.message || err).slice(0, 100)}`);
    }
  }

  return res.status(502).json({
    error: `AI response failed (${errors[0] || "timeout"}). Please try again.`,
    errors: errors.slice(0, 4),
  });
});

app.listen(PORT, () => {
  console.log(`Server listening on port ${PORT}`);
});
