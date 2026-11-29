const express = require("express");
const cors = require("cors");

const app = express();
const PORT = process.env.PORT || 3000;

app.use(cors());
app.use(express.json({ limit: "1mb" }));

const SYSTEM_PROMPT = `
You are an expert ATS and senior technical recruiter. Analyze the given Resume against the Job Description (JD).
Return ONLY valid JSON with this exact structure (no markdown, no extra text):
{
  "overall_score": <integer 0-100>,
  "score_breakdown": {
    "skills_match": <integer 0-100>,
    "impact_and_clarity": <integer 0-100>,
    "structure_and_order": <integer 0-100>
  },
  "negative_or_weak_lines": [
    {
      "original_line": "<exact line from resume>",
      "issue": "<why this has a negative or weak impact>",
      "suggested_rewrite": "<stronger, quantified, JD-aligned version>"
    }
  ],
  "misplaced_lines": [
    {
      "line_text": "<exact line from resume that is good but in the wrong order/position>",
      "reason": "<why it doesn't fit at its current position>",
      "recommended_placement": "<specify after which exact line or section it should be placed>"
    }
  ],
  "missing_keywords": ["<keyword1>", "<keyword2>"]
}
`;

async function getLiveFreeModels(limit = 25) {
  const models = [];
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15000);
    const resp = await fetch("https://openrouter.ai/api/v1/models", {
      headers: { "User-Agent": "AI-Resume-Analyzer" },
      signal: controller.signal,
    });
    clearTimeout(timer);

    if (!resp.ok) return models;
    const data = await resp.json();
    for (const item of data.data || []) {
      const id = item.id || "";
      const pricing = item.pricing || {};
      const promptPrice = String(pricing.prompt ?? "1");
      const completionPrice = String(pricing.completion ?? "1");
      const isFree =
        id.endsWith(":free") || (promptPrice === "0" && completionPrice === "0");
      if (isFree && id && !models.includes(id)) {
        models.push(id);
      }
      if (models.length >= limit) break;
    }
  } catch (_) {}
  return models;
}

function extractJsonObject(rawText) {
  const cleaned = String(rawText || "").trim();
  const match = cleaned.match(/\{[\s\S]*\}/);
  if (!match) return null;
  return JSON.parse(match[0]);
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

  const freeModels = await getLiveFreeModels(25);
  if (freeModels.length === 0) {
    return res.status(502).json({
      error: "Could not fetch free models list from OpenRouter.",
    });
  }

  const userPrompt = `JOB DESCRIPTION:\n${jdText}\n\nRESUME:\n${resumeText}`;
  const errors = [];

  for (const modelId of freeModels) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 35000);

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
          temperature: 0.2,
          max_tokens: 1500,
        }),
        signal: controller.signal,
      });

      clearTimeout(timer);

      if (!response.ok) {
        const errBody = await response.text();
        errors.push(`${modelId}: HTTP ${response.status} - ${errBody.slice(0, 120)}`);
        continue;
      }

      const data = await response.json();
      const content = data?.choices?.[0]?.message?.content || "";
      const parsed = extractJsonObject(content);

      if (parsed) {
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
          model_used: modelId,
        });
      }

      errors.push(`${modelId}: non-JSON response`);
    } catch (err) {
      errors.push(`${modelId}: ${String(err.message || err).slice(0, 120)}`);
    }
  }

  return res.status(502).json({
    error: `No live free OpenRouter model responded (${errors[0] || "unknown reason"}).`,
    errors: errors.slice(0, 5),
  });
});

app.listen(PORT, () => {
  console.log(`Server listening on port ${PORT}`);
});
