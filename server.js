import express from 'express';
import cors from 'cors';
import multer from 'multer';
import dotenv from 'dotenv';
import { createRequire } from 'module';

dotenv.config();
const require = createRequire(import.meta.url);

const app = express();
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024 } });

app.use(cors());
app.use(express.json({ limit: '1mb' }));
app.use(express.static('public'));

const HF_TOKEN = process.env.HF_TOKEN;
const HF_MODEL = process.env.HF_MODEL || 'sentence-transformers/all-MiniLM-L6-v2';
const HF_URL = `https://router.huggingface.co/hf-inference/models/${HF_MODEL}/pipeline/feature-extraction`;

/* ---------------- Embeddings via Hugging Face ---------------- */

async function embed(texts) {
  if (!HF_TOKEN) throw new Error('HF_TOKEN is not set. Copy .env.example to .env and add your Hugging Face token.');

  // Free inference endpoints cold-start; retry while the model loads.
  for (let attempt = 0; attempt < 4; attempt++) {
    const res = await fetch(HF_URL, {
      method: 'POST',
      headers: { Authorization: `Bearer ${HF_TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ inputs: texts, options: { wait_for_model: true } }),
    });

    if (res.status === 503) { await new Promise(r => setTimeout(r, 4000)); continue; }
    if (!res.ok) throw new Error(`Hugging Face error ${res.status}: ${(await res.text()).slice(0, 300)}`);

    const data = await res.json();
    // Model may return token-level vectors — mean-pool them down to one vector per text.
    return data.map(v => (Array.isArray(v[0]) ? meanPool(v) : v));
  }
  throw new Error('Hugging Face model did not finish loading. Try again in a minute.');
}

const meanPool = tokens =>
  tokens[0].map((_, i) => tokens.reduce((s, t) => s + t[i], 0) / tokens.length);

const cosine = (a, b) => {
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) { dot += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i]; }
  return dot / (Math.sqrt(na) * Math.sqrt(nb) || 1);
};

/* ---------------- Keyword gap analysis ---------------- */

const STOP = new Set(('a,an,and,are,as,at,be,by,for,from,has,have,in,is,it,its,of,on,or,that,the,to,with,will,you,your,we,our,they,this,their,using,able,work,working,role,team,teams,years,year,experience,strong,good,great,excellent,ability,etc,including,across,within,who,what,when,plus,must,should,can,may,new,other,more,most,well,also,all,any,been,but,not,into,out,up,them,than,then,there,these,those,he,she,his,her,if,per,via,such,each,both,over,under,about,after,before,between,through,during,while,where,which,would,could,required,requirements,responsibilities,preferred,candidate,candidates,looking,join,help,build,building,developer,development,software,engineer,engineering').split(','));

function tokenize(text) {
  return (text.toLowerCase().match(/[a-z][a-z0-9+#.\-]{1,}/g) || [])
    .map(w => w.replace(/[.\-]+$/, ''))
    .filter(w => w.length > 2 && !STOP.has(w));
}

function phrases(text) {
  const words = tokenize(text);
  const out = new Map();
  for (const w of words) out.set(w, (out.get(w) || 0) + 1);
  for (let i = 0; i < words.length - 1; i++) {
    const bg = `${words[i]} ${words[i + 1]}`;
    out.set(bg, (out.get(bg) || 0) + 1);
  }
  return out;
}

function keywordGap(resume, jd) {
  const jdTerms = phrases(jd);
  const resumeText = resume.toLowerCase();
  const missing = [];
  const matched = [];

  for (const [term, count] of jdTerms) {
    if (count < 2 && term.includes(' ')) continue;   // ignore one-off bigrams
    if (term.includes(' ') ? resumeText.includes(term) : new RegExp(`\\b${term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`).test(resumeText)) {
      matched.push({ term, count });
    } else {
      missing.push({ term, count });
    }
  }

  const bySalience = (a, b) => b.count - a.count || b.term.length - a.term.length;
  return {
    missing: missing.sort(bySalience).slice(0, 25),
    matched: matched.sort(bySalience).slice(0, 25),
    coverage: matched.length / (matched.length + missing.length || 1),
  };
}

/* ---------------- Scoring ---------------- */

function verdict(score) {
  if (score >= 80) return { label: 'Strong match', advice: 'Apply. Lead your summary with the top matched keywords.' };
  if (score >= 65) return { label: 'Good match', advice: 'Worth applying. Work 3-5 of the missing keywords into your bullets first.' };
  if (score >= 50) return { label: 'Partial match', advice: 'Rewrite your summary and top role to mirror this JD before applying.' };
  return { label: 'Weak match', advice: 'This role is far from your current positioning. Target closer roles or reframe heavily.' };
}

app.post('/api/match', async (req, res) => {
  try {
    const { resume = '', jd = '' } = req.body;
    if (resume.trim().length < 100 || jd.trim().length < 100) {
      return res.status(400).json({ error: 'Paste at least 100 characters of both the resume and the job description.' });
    }

    const [rv, jv] = await embed([resume.slice(0, 8000), jd.slice(0, 8000)]);
    const semantic = cosine(rv, jv);
    const gap = keywordGap(resume, jd);

    // 65% semantic fit, 35% literal keyword coverage (ATS filters are literal).
    const score = Math.round((semantic * 0.65 + gap.coverage * 0.35) * 100);

    res.json({
      score,
      semanticSimilarity: +(semantic * 100).toFixed(1),
      keywordCoverage: +(gap.coverage * 100).toFixed(1),
      ...verdict(score),
      missingKeywords: gap.missing.map(m => m.term),
      matchedKeywords: gap.matched.map(m => m.term),
      model: HF_MODEL,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/extract-pdf', upload.single('file'), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ error: 'No file uploaded.' });
    const pdfParse = require('pdf-parse');
    const { text } = await pdfParse(req.file.buffer);
    res.json({ text: text.replace(/\s+\n/g, '\n').trim() });
  } catch (err) {
    res.status(500).json({ error: `Could not read the PDF: ${err.message}` });
  }
});

app.get('/api/health', (_, res) => res.json({ ok: true, model: HF_MODEL, tokenConfigured: !!HF_TOKEN }));

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`ResumeRank running on http://localhost:${PORT}`));
